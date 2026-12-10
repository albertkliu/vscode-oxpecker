import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import * as cp from 'child_process';

let outputChannel: vscode.OutputChannel;
let statusBarItem: vscode.StatusBarItem;
let rpcRequestId = 1;

// 当前激活的发送目标端口（默认 10500）
let currentActivePort: number = 10500;
// 记录当前工作区绑定的 Rhino 环境路径 (供切换和卸载时精准定位)
let currentRhinoEnvPath: string | undefined = undefined;

// ==========================================
// 1. Python 环境探测与配置 (Win / macOS)
// ==========================================

function scanRhinoPythonEnvironments(): string[] {
    const homeDir = os.homedir();
    const rhinocodeDir = path.join(homeDir, '.rhinocode');
    const detectedEnvs: string[] = [];

    if (fs.existsSync(rhinocodeDir)) {
        try {
            const items = fs.readdirSync(rhinocodeDir);
            for (const item of items) {
                const fullItemPath = path.join(rhinocodeDir, item);
                if (fs.statSync(fullItemPath).isDirectory() && (item.startsWith('py') || item.startsWith('python'))) {
                    detectedEnvs.push(fullItemPath);
                }
            }
        } catch { }
    }

    detectedEnvs.sort((a, b) => {
        const nameA = path.basename(a).toLowerCase();
        const nameB = path.basename(b).toLowerCase();

        const versionMatchA = nameA.match(/py(\d+)/);
        const versionMatchB = nameB.match(/py(\d+)/);
        const verA = versionMatchA ? parseInt(versionMatchA[1], 10) : 0;
        const verB = versionMatchB ? parseInt(versionMatchB[1], 10) : 0;

        if (verA !== verB) {
            return verB - verA;
        }

        const rhMatchA = nameA.match(/rh(\d+)/);
        const rhMatchB = nameB.match(/rh(\d+)/);
        const rhA = rhMatchA ? parseInt(rhMatchA[1], 10) : 0;
        const rhB = rhMatchB ? parseInt(rhMatchB[1], 10) : 0;

        if (rhA !== rhB) {
            return rhB - rhA;
        }

        return b.localeCompare(a);
    });

    return detectedEnvs;
}

function getPythonExecutable(envPath: string): string | undefined {
    const candidates = process.platform === 'win32'
        ? [path.join(envPath, 'python.exe')]
        : [
            path.join(envPath, 'bin', 'python3'),
            path.join(envPath, 'bin', 'python')
        ];

    return candidates.find(p => fs.existsSync(p));
}

function resolveEnvRootFromPythonPath(pythonPath: string): string {
    const parentDir = path.dirname(pythonPath);
    // macOS 下解释器位于 <envPath>/bin/python(3)，需要再向上一级
    if (process.platform !== 'win32' && path.basename(parentDir) === 'bin') {
        return path.dirname(parentDir);
    }
    return parentDir;
}

function getRhinoPythonLibPaths(envPath: string): string[] {
    const paths = [
        envPath,
        path.join(envPath, 'site-rhinopython'),
        path.join(envPath, 'site-interop')
    ];

    if (process.platform === 'win32') {
        paths.push(path.join(envPath, 'Lib', 'site-packages'));
    } else {
        // macOS 下通常为 lib/python3.x/site-packages
        const macLibDir = path.join(envPath, 'lib');
        if (fs.existsSync(macLibDir)) {
            try {
                for (const entry of fs.readdirSync(macLibDir)) {
                    if (entry.startsWith('python')) {
                        paths.push(path.join(macLibDir, entry, 'site-packages'));
                    }
                }
            } catch { }
        }
    }

    return paths.filter(p => fs.existsSync(p));
}

function isRhinoModeEnabled(): boolean {
    const config = vscode.workspace.getConfiguration('oxpecker');
    return config.get<boolean>('enableRhinoMode', false);
}

async function syncToPythonExtension(envPath: string, enable: boolean) {
    const pythonExe = getPythonExecutable(envPath);
    if (!pythonExe) return;

    const hasWorkspace = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders.length > 0;
    const targetConfig = hasWorkspace ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;

    try {
        const pyConfig = vscode.workspace.getConfiguration('python');
        const pyAnalysisConfig = vscode.workspace.getConfiguration('python.analysis');

        if (enable) {
            await pyConfig.update('defaultInterpreterPath', pythonExe, targetConfig);
            const libPaths = getRhinoPythonLibPaths(envPath);
            await pyAnalysisConfig.update('extraPaths', libPaths, targetConfig);
            outputChannel.appendLine(`[Oxpecker] 🚀 已为当前工作区注入环境: ${path.basename(envPath)}`);
        } else {
            await pyConfig.update('defaultInterpreterPath', undefined, targetConfig);
            await pyAnalysisConfig.update('extraPaths', undefined, targetConfig);
            outputChannel.appendLine(`[Oxpecker] 💤 已清理 Rhino 配置，恢复普通 Python 模式`);
        }
    } catch (e: any) {
        outputChannel.appendLine(`[Oxpecker] 写入配置失败: ${e.message}`);
    }
}

// ==========================================
// 2. 自动化安装与卸载语法库
// ==========================================

function checkPackageInstalled(pythonExe: string, packageName: string): Promise<boolean> {
    return new Promise((resolve) => {
        cp.execFile(pythonExe, ['-m', 'pip', 'show', packageName], (error) => {
            resolve(!error);
        });
    });
}

async function ensureRhinoStubs() {
    if (!currentRhinoEnvPath) return;
    const envPath = currentRhinoEnvPath;
    const pythonExe = getPythonExecutable(envPath);
    if (!pythonExe) return;

    const hasStubs = await checkPackageInstalled(pythonExe, 'Rhino-stubs');
    if (hasStubs) {
        outputChannel.appendLine(`[Oxpecker] 语法存根库已存在，跳过安装 (${path.basename(envPath)})`);
        return;
    }

    const selection = await vscode.window.showInformationMessage(
        `Oxpecker: 首次在 ${path.basename(envPath)} 环境下使用，需要安装 Rhino 语法提示库 (代码补全) 以获得最佳体验，是否立即自动安装？`,
        '立即安装', '稍后提醒'
    );

    if (selection === '立即安装') {
        outputChannel.appendLine(`[Oxpecker] 用户点击了立即安装，准备拉起 pip...`);
        outputChannel.show(true);

        await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: `Oxpecker: 正在后台为 ${path.basename(envPath)} 下载 Rhino 语法库...`,
            cancellable: false
        }, async () => {
            return new Promise<void>((resolve) => {
                const args = ['-m', 'pip', 'install', 'Rhino-stubs', 'Grasshopper-stubs'];
                outputChannel.appendLine(`[Oxpecker] 执行命令: "${pythonExe}" ${args.join(' ')}`);

                cp.execFile(pythonExe, args, (error, stdout, stderr) => {
                    if (error) {
                        outputChannel.appendLine(`[Oxpecker] ❌ 安装失败! 错误信息:\n${stderr || error.message}`);
                        vscode.window.showErrorMessage('语法库安装失败，请查看 Oxpecker 输出面板。');
                    } else {
                        outputChannel.appendLine(`[Oxpecker] ✅ 安装成功! 返回信息:\n${stdout}`);
                        vscode.window.showInformationMessage('Rhino 语法库安装成功！代码高亮和补全已完全激活。');
                    }
                    resolve();
                });
            });
        });
    } else {
        outputChannel.appendLine(`[Oxpecker] 用户选择稍后安装。`);
    }
}

async function uninstallRhinoStubs() {
    if (!currentRhinoEnvPath) {
        vscode.window.showWarningMessage('未激活 Rhino 模式，无法定位环境并执行卸载。');
        return;
    }
    const envPath = currentRhinoEnvPath;
    const pythonExe = getPythonExecutable(envPath);
    if (!pythonExe) {
        vscode.window.showErrorMessage(`未找到 Python 可执行文件: ${envPath}`);
        return;
    }

    const selection = await vscode.window.showWarningMessage(
        `确定要从 ${path.basename(envPath)} 环境卸载 Rhino 语法补全库吗？这会导致代码高亮失效。`,
        '确认卸载', '取消'
    );

    if (selection === '确认卸载') {
        await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: `Oxpecker: 正在卸载 ${path.basename(envPath)} 的语法库...`,
            cancellable: false
        }, async () => {
            return new Promise<void>((resolve) => {
                const args = ['-m', 'pip', 'uninstall', 'Rhino-stubs', 'Grasshopper-stubs', '-y'];
                cp.execFile(pythonExe, args, (error, stdout, stderr) => {
                    if (error) {
                        outputChannel.appendLine(`[Oxpecker] 卸载失败: ${stderr || error.message}`);
                        vscode.window.showErrorMessage('卸载失败，详情请看输出面板。');
                    } else {
                        outputChannel.appendLine(`[Oxpecker] 卸载成功:\n${stdout}`);
                        vscode.window.showInformationMessage(`已成功从 ${path.basename(envPath)} 卸载 Rhino 语法补全库。`);
                    }
                    resolve();
                });
            });
        });
    }
}

// ==========================================
// 3. 核心通信模块 (标准 JSON-RPC HTTP)
// ==========================================

function getMcpServerUrl(port: number = currentActivePort): string {
    return `http://127.0.0.1:${port}/`;
}

async function scanAvailableRhinoPorts(startPort = 10500, endPort = 10510): Promise<{ port: number, tools: number }[]> {
    const activeInstances: { port: number, tools: number }[] = [];
    const promises = [];

    for (let p = startPort; p <= endPort; p++) {
        promises.push((async () => {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 300);
            try {
                const response = await fetch(`http://127.0.0.1:${p}/`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
                    signal: controller.signal
                });
                if (response.ok) {
                    const data: any = await response.json();
                    if (data.result && data.result.tools) {
                        activeInstances.push({ port: p, tools: data.result.tools.length });
                    }
                }
            } catch {
                // Ignore timeout/connection refused
            } finally {
                clearTimeout(timeoutId);
            }
        })());
    }

    await Promise.all(promises);
    return activeInstances.sort((a, b) => a.port - b.port);
}

async function callJsonRpc(method: string, params: any = {}, timeoutMs = 15000): Promise<any> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    try {
        const response = await fetch(getMcpServerUrl(), {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                jsonrpc: "2.0",
                id: rpcRequestId++,
                method: method,
                params: params
            }),
            signal: controller.signal
        });

        if (!response.ok) {
            throw new Error(`HTTP 状态码: ${response.status}`);
        }

        const data: any = await response.json();
        if (data.error) {
            throw new Error(`[${data.error.code}] ${data.error.message}`);
        }

        return data.result;
    } catch (err: any) {
        if (err.name === 'AbortError') {
            throw new Error(`通信超时 (${timeoutMs / 1000}s)，Rhino 未响应`);
        }
        throw err;
    } finally {
        clearTimeout(timeoutId);
    }
}

async function checkRhinoConnection(): Promise<boolean> {
    try {
        const result = await callJsonRpc("tools/list", {}, 4000);
        const toolCount = result?.tools?.length || 0;
        outputChannel.appendLine(`[Oxpecker] 成功连接端口 :${currentActivePort} (检测到 ${toolCount} 个可用工具)`);
        updateStatusBar(true);
        return true;
    } catch (err: any) {
        outputChannel.appendLine(`[Oxpecker] 端口 :${currentActivePort} 未连接 (${err.message})`);
        updateStatusBar(false);
        return false;
    }
}

async function runCodeInRhino(code: string, fileName: string, isSelection: boolean) {
    outputChannel.show(true);
    outputChannel.appendLine(`[Oxpecker] 发送${isSelection ? '选区代码' : '文件'}至端口 :${currentActivePort} (${path.basename(fileName)})`);

    const isCSharp = fileName.toLowerCase().endsWith('.cs');
    const toolName = isCSharp ? 'run_csharp' : 'run_python';

    let payload = code;
    if (!isCSharp && fileName && !fileName.startsWith('Untitled')) {
        const fileDir = path.dirname(fileName).replace(/\\/g, '/');
        const filePath = fileName.replace(/\\/g, '/');

        // 压缩为单行，避免报错行号大幅偏移，并用 JSON.stringify 安全转义路径
        const safeBootstrap = `import os, sys; __file__ = ${JSON.stringify(filePath)}; _ox_dir = ${JSON.stringify(fileDir)}; os.path.isdir(_ox_dir) and os.chdir(_ox_dir); (_ox_dir not in sys.path) and sys.path.insert(0, _ox_dir)`;
        payload = safeBootstrap + '\n' + code;
    }

    try {
        await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: isSelection ? "Oxpecker: 正在执行选区代码..." : "Oxpecker: 正在执行脚本...",
            cancellable: false
        }, async () => {
            const result = await callJsonRpc("tools/call", {
                name: toolName,
                arguments: { script: payload }
            }, 120000);

            outputChannel.appendLine(`[Rhino 输出]:`);

            function printMcpPayload(payloadData: any) {
                if (!payloadData) return;
                if (typeof payloadData === 'string') {
                    const trimmed = payloadData.trim();
                    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
                        try {
                            const parsed = JSON.parse(trimmed);
                            if ('stdout' in parsed || 'stderr' in parsed) {
                                printMcpPayload(parsed);
                                return;
                            }
                        } catch { }
                    }
                    outputChannel.appendLine(payloadData);
                    return;
                }
                if (typeof payloadData === 'object') {
                    if ('isError' in payloadData && payloadData.isError) {
                        outputChannel.appendLine(`[MCP 错误]: 工具调用失败`);
                    }
                    if ('stdout' in payloadData && payloadData.stdout) {
                        outputChannel.append(payloadData.stdout);
                    }
                    if ('stderr' in payloadData && payloadData.stderr) {
                        outputChannel.appendLine(`[错误输出]:\n${payloadData.stderr}`);
                    }
                    if (!('stdout' in payloadData) && !('stderr' in payloadData)) {
                        outputChannel.appendLine(JSON.stringify(payloadData, null, 2));
                    }
                }
            }

            if (result?.content && Array.isArray(result.content)) {
                for (const item of result.content) {
                    if (item.type === 'text' && item.text) {
                        printMcpPayload(item.text);
                    } else if (item.text) {
                        outputChannel.appendLine(item.text);
                    }
                }
            } else {
                printMcpPayload(result);
            }

            vscode.window.showInformationMessage(`Oxpecker: 执行完成`);
            updateStatusBar(true);
        });
    } catch (error: any) {
        outputChannel.appendLine(`[Oxpecker 错误] 执行失败: ${error.message}`);
        vscode.window.showErrorMessage(`Oxpecker 执行失败: ${error.message}`);
        updateStatusBar(false);
    }
}

function updateStatusBar(isConnected: boolean) {
    if (!statusBarItem) return;
    const isEnabled = isRhinoModeEnabled();

    if (isEnabled) {
        const envName = currentRhinoEnvPath ? path.basename(currentRhinoEnvPath) : '未知';
        statusBarItem.text = `$(rocket) Oxpecker [${envName} | :${currentActivePort} ${isConnected ? '连' : '断'}]`;
        statusBarItem.tooltip = `Rhino 模式: 已开启\n当前环境: ${envName}\nMCP 端口: ${currentActivePort} (${isConnected ? '正常' : '异常'})\n点击打开控制面板`;
        statusBarItem.backgroundColor = isConnected ? undefined : new vscode.ThemeColor('statusBarItem.warningBackground');
    } else {
        statusBarItem.text = `$(plug) Oxpecker [休眠]`;
        statusBarItem.tooltip = `Rhino 模式: 未开启\n点击启用以获得代码补全并连接 Rhino`;
        statusBarItem.backgroundColor = undefined;
    }
    statusBarItem.show();
}

// ==========================================
// 4. 插件生命周期与命令
// ==========================================

export function activate(context: vscode.ExtensionContext) {
    outputChannel = vscode.window.createOutputChannel("Oxpecker");

    statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    statusBarItem.command = 'oxpecker.showMenu';
    context.subscriptions.push(statusBarItem);

    // 初始状态恢复
    const isEnabled = isRhinoModeEnabled();
    updateStatusBar(false);

    if (isEnabled) {
        const envs = scanRhinoPythonEnvironments();
        if (envs.length > 0) {
            // 尝试从工作区设置恢复最后一次的环境
            const currentPythonPath = vscode.workspace.getConfiguration('python').get<string>('defaultInterpreterPath');
            if (currentPythonPath && currentPythonPath.includes('.rhinocode')) {
                currentRhinoEnvPath = resolveEnvRootFromPythonPath(currentPythonPath);
            } else {
                currentRhinoEnvPath = envs[0];
            }
            syncToPythonExtension(currentRhinoEnvPath, true);
            ensureRhinoStubs();
        }
        checkRhinoConnection();
    }

    const runCommand = vscode.commands.registerCommand('oxpecker.run', async () => {
        let editor = vscode.window.activeTextEditor;

        const isCodeEditor = (ed: vscode.TextEditor | undefined) => {
            if (!ed) return false;
            const doc = ed.document;
            if (doc.uri.scheme === 'output' || doc.fileName.includes('extension-output')) return false;
            return doc.languageId === 'python' || doc.languageId === 'csharp';
        };

        if (!isCodeEditor(editor)) {
            const fallbackEditor = vscode.window.visibleTextEditors.find(ed => isCodeEditor(ed));
            if (fallbackEditor) editor = fallbackEditor;
        }

        if (!editor || !isCodeEditor(editor)) {
            vscode.window.showWarningMessage('请先在工作区打开一个 Python (.py) 或 C# (.cs) 代码文件！');
            return;
        }

        const document = editor.document;
        const selection = editor.selection;
        const isSelection = !selection.isEmpty;
        const code = isSelection ? document.getText(selection) : document.getText();

        if (!code.trim()) {
            vscode.window.showWarningMessage('代码内容为空！');
            return;
        }

        if (!isSelection && document.isDirty) {
            await document.save();
        }

        await runCodeInRhino(code, document.fileName, isSelection);
    });

    const showMenuCommand = vscode.commands.registerCommand('oxpecker.showMenu', async () => {
        const isEnabledNow = isRhinoModeEnabled();
        const currentEnvName = currentRhinoEnvPath ? path.basename(currentRhinoEnvPath) : '未知';

        const items: vscode.QuickPickItem[] = [
            {
                label: isEnabledNow ? '$(stop-circle) 关闭 Rhino 模式' : '$(play-circle) 开启 Rhino 模式',
                description: isEnabledNow ? `当前环境: ${currentEnvName} (点击关闭)` : '扫描环境并注入',
            }
        ];

        if (isEnabledNow) {
            items.push(
                {
                    label: '$(versions) 切换 Rhino 环境版本',
                    description: `当前激活: ${currentEnvName}`,
                    detail: '在 Rhino 8, Rhino 9 等不同 Python 环境间自由切换'
                },
                {
                    label: '$(search) 扫描并选择 Rhino 窗口 (多开切换)',
                    description: `当前激活端口: ${currentActivePort}`,
                    detail: '自动扫描后台所有正在运行的 Rhino 实例，切换代码发送目标'
                },
                {
                    label: '$(plug) 手动输入 Rhino 端口',
                    description: `当前端口: ${currentActivePort}`,
                    detail: '若在 Rhino 中通过 MCPStart 设置了 10500-10510 之外的端口，请在此输入'
                },
                {
                    label: '$(trash) 卸载 Rhino 语法补全库',
                    description: `清除 ${currentEnvName} 下的 Rhino-stubs`,
                    detail: '清理环境或重装补全库'
                }
            );
        }

        items.push({
            label: '$(lightbulb) 帮助：如何在 Rhino 中连接 Oxpecker？',
            description: '查看 MCP 启动与端口查询指南'
        });

        const selected = await vscode.window.showQuickPick(items, { placeHolder: 'Oxpecker 控制面板' });
        if (!selected) return;

        // 1. 开关逻辑
        if (selected.label.includes('开启 Rhino 模式')) {
            const envs = scanRhinoPythonEnvironments();
            if (envs.length === 0) {
                vscode.window.showErrorMessage('未能在本机探测到任何 Rhino Python 环境！');
                return;
            }

            let chosenEnv = envs[0];
            if (envs.length > 1) {
                const envItems = envs.map(e => ({ label: path.basename(e), description: e, envPath: e }));
                const selEnv = await vscode.window.showQuickPick(envItems, { placeHolder: '检测到多个 Rhino 环境，请选择你要在当前工作区使用的版本：' });
                if (!selEnv) return;
                chosenEnv = selEnv.envPath;
            }

            currentRhinoEnvPath = chosenEnv;
            const targetConfig = (vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders.length > 0)
                ? vscode.ConfigurationTarget.Workspace
                : vscode.ConfigurationTarget.Global;
            await vscode.workspace.getConfiguration('oxpecker').update('enableRhinoMode', true, targetConfig);

            await syncToPythonExtension(chosenEnv, true);
            ensureRhinoStubs();
            await checkRhinoConnection();
        }

        else if (selected.label.includes('关闭 Rhino 模式')) {
            const targetConfig = (vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders.length > 0)
                ? vscode.ConfigurationTarget.Workspace
                : vscode.ConfigurationTarget.Global;
            await vscode.workspace.getConfiguration('oxpecker').update('enableRhinoMode', false, targetConfig);
            if (currentRhinoEnvPath) {
                await syncToPythonExtension(currentRhinoEnvPath, false);
            }
            currentRhinoEnvPath = undefined;
            updateStatusBar(false);
        }

        // 2. 切换环境逻辑
        else if (selected.label.includes('切换 Rhino 环境版本')) {
            const envs = scanRhinoPythonEnvironments();
            const envItems = envs.map(e => ({
                label: path.basename(e),
                description: e === currentRhinoEnvPath ? '(当前激活)' : '',
                envPath: e
            }));
            const selEnv = await vscode.window.showQuickPick(envItems, { placeHolder: '请选择新的 Rhino 环境：' });
            if (selEnv && selEnv.envPath !== currentRhinoEnvPath) {
                if (currentRhinoEnvPath) await syncToPythonExtension(currentRhinoEnvPath, false);
                currentRhinoEnvPath = selEnv.envPath;
                await syncToPythonExtension(currentRhinoEnvPath, true);
                vscode.window.showInformationMessage(`✅ 工作区环境已切换为: ${path.basename(currentRhinoEnvPath)}`);
                ensureRhinoStubs();
                await checkRhinoConnection();
            }
        }

        // 3. 扫描多开逻辑
        else if (selected.label.includes('扫描并选择 Rhino 窗口')) {
            vscode.window.showInformationMessage('正在扫描后台 Rhino 实例...');
            const instances = await scanAvailableRhinoPorts();

            if (instances.length === 0) {
                vscode.window.showWarningMessage('未扫描到任何活跃的 Rhino 实例 (检测段: 10500-10510)。如使用了其他端口，请点击“手动输入 Rhino 端口”。');
                return;
            }

            const portItems = instances.map(inst => ({
                label: `$(window) Rhino 实例 (端口: ${inst.port})`,
                description: inst.port === currentActivePort ? '(当前激活)' : '',
                detail: `检测到可用工具: ${inst.tools} 个`,
                port: inst.port
            }));

            const selectedPort = await vscode.window.showQuickPick(portItems, {
                placeHolder: `扫描到 ${instances.length} 个 Rhino 实例，请选择代码发送目标：`
            });

            if (selectedPort) {
                currentActivePort = selectedPort.port;
                const ok = await checkRhinoConnection();
                if (ok) {
                    vscode.window.showInformationMessage(`✅ 代码发送目标已切换为 Rhino (端口 ${currentActivePort})`);
                }
            }
        }

        // 4. 手动输入端口逻辑
        else if (selected.label.includes('手动输入 Rhino 端口')) {
            const input = await vscode.window.showInputBox({
                prompt: '请输入 Rhino 中 MCPStatus 显示的通信端口号',
                value: String(currentActivePort),
                validateInput: (val) => {
                    const port = Number(val);
                    return Number.isInteger(port) && port > 0 && port <= 65535
                        ? null
                        : '请输入有效的端口号 (1 - 65535)';
                }
            });

            if (input) {
                currentActivePort = Number(input);
                const ok = await checkRhinoConnection();
                if (ok) {
                    vscode.window.showInformationMessage(`✅ 代码发送目标已切换为 Rhino (端口 ${currentActivePort})`);
                } else {
                    vscode.window.showWarningMessage(`无法连接到端口 :${currentActivePort}，请先在 Rhino 中输入 MCPStatus 确认服务是否启动。`);
                }
            }
        }

        // 5. 卸载逻辑
        else if (selected.label.includes('卸载 Rhino 语法补全库')) {
            await uninstallRhinoStubs();
        }

        // 6. 帮助逻辑（保留弹窗）
        else if (selected.label.includes('帮助')) {
            const helpText =
                "如何在 Rhino 8/9 中开启连接：\n\n" +
                "1. 打开 Rhino。\n" +
                "2. 在命令栏输入 MCPStart 启动服务，并按提示设定通信端口（建议 10500-10510，默认 10500）。\n" +
                "3. 如需查询当前通信端口与运行状态，可在命令栏输入 MCPStatus。\n" +
                "4. 回到 VS Code，在 Oxpecker 菜单点击“扫描并选择 Rhino 窗口”（或“手动输入 Rhino 端口”）进行连接。\n" +
                "5. 选中文本或打开脚本后，按 Ctrl+R / Cmd+R 即可一键发送代码！";

            vscode.window.showInformationMessage(helpText, { modal: true }, "明白了");
        }
    });

    context.subscriptions.push(runCommand, showMenuCommand);
}

export function deactivate() {
    outputChannel?.dispose();
    statusBarItem?.dispose();
}