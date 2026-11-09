/**
 * Oxpecker: Rhino MCP Runner for VS Code
 * 
 * Minimal & Stable Core Version.
 * Connects VS Code to Rhino 8 MCP Server via JSON-RPC.
 */

import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';

let outputChannel: vscode.OutputChannel;
let statusBarItem: vscode.StatusBarItem;
let rpcRequestId = 1;

// ==========================================
// 1. Python 环境探测 (纯只读探测，绝不写入/污染环境)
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
        if (a.includes('py39') && !b.includes('py39')) return -1;
        if (!a.includes('py39') && b.includes('py39')) return 1;
        return a.localeCompare(b);
    });

    return detectedEnvs;
}

function getRhinoPythonLibPaths(envPath: string): string[] {
    const candidates = [
        envPath,
        path.join(envPath, 'Lib', 'site-packages'),
        path.join(envPath, 'site-rhinopython'),
        path.join(envPath, 'site-interop'),
        path.join(os.homedir(), '.rhinocode', 'stubs')
    ];

    return candidates.filter(p => fs.existsSync(p));
}

async function syncToPythonExtension(envPath: string) {
    const pythonExe = process.platform === 'win32'
        ? path.join(envPath, 'python.exe')
        : path.join(envPath, 'bin', 'python');

    if (!fs.existsSync(pythonExe)) return;

    outputChannel.appendLine(`[Oxpecker] 探测到 Rhino Python: ${envPath}`);

    const hasWorkspace = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders.length > 0;
    const targetConfig = hasWorkspace ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;

    try {
        const pyConfig = vscode.workspace.getConfiguration('python');
        await pyConfig.update('defaultInterpreterPath', pythonExe, targetConfig);

        const libPaths = getRhinoPythonLibPaths(envPath);
        const pyAnalysisConfig = vscode.workspace.getConfiguration('python.analysis');
        const currentExtra = pyAnalysisConfig.get<string[]>('extraPaths') || [];
        const merged = Array.from(new Set([...currentExtra, ...libPaths]));
        await pyAnalysisConfig.update('extraPaths', merged, targetConfig);
    } catch (e: any) {
        outputChannel.appendLine(`[Oxpecker] 同步配置跳过: ${e.message}`);
    }
}

// ==========================================
// 2. 核心通信模块 (标准 JSON-RPC HTTP)
// ==========================================

function getMcpServerPort(): number {
    const config = vscode.workspace.getConfiguration('oxpecker');
    return config.get<number>('mcpPort', 10501);
}

function getMcpServerUrl(): string {
    return `http://127.0.0.1:${getMcpServerPort()}/`;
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
    const port = getMcpServerPort();
    try {
        const result = await callJsonRpc("tools/list", {}, 4000);
        const toolCount = result?.tools?.length || 0;
        outputChannel.appendLine(`[Oxpecker] 成功连接端口 :${port} (检测到 ${toolCount} 个可用工具)`);
        updateStatusBar(true);
        return true;
    } catch (err: any) {
        outputChannel.appendLine(`[Oxpecker] 端口 :${port} 未连接 (${err.message})`);
        updateStatusBar(false);
        return false;
    }
}

async function runCodeInRhino(code: string, fileName: string, isSelection: boolean) {
    outputChannel.show(true);
    outputChannel.appendLine(`[Oxpecker] 发送${isSelection ? '选区代码' : '文件'}: ${path.basename(fileName)}`);

    const isCSharp = fileName.toLowerCase().endsWith('.cs');
    const toolName = isCSharp ? 'run_csharp' : 'run_python';

    // 仅注入轻量安全的 __file__ 与 os.chdir，不破坏系统全局导入
    let payload = code;
    if (!isCSharp && fileName && !fileName.startsWith('Untitled')) {
        const fileDir = path.dirname(fileName).replace(/\\/g, '/');
        const filePath = fileName.replace(/\\/g, '/');

        const safeBootstrap = [
            `import os, sys`,
            `__file__ = r"${filePath}"`,
            `try: os.chdir(r"${fileDir}")`,
            `except Exception: pass`,
            `if r"${fileDir}" not in sys.path: sys.path.insert(0, r"${fileDir}")`,
            ``
        ].join('\n');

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

            // 辅助解析函数：尝试解析 JSON 字符串中的 stdout / stderr
            function printMcpPayload(payload: any) {
                if (!payload) return;

                // 如果是 string，尝试解析是否为 JSON
                if (typeof payload === 'string') {
                    const trimmed = payload.trim();
                    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
                        try {
                            const parsed = JSON.parse(trimmed);
                            if ('stdout' in parsed || 'stderr' in parsed) {
                                printMcpPayload(parsed);
                                return;
                            }
                        } catch { }
                    }
                    outputChannel.appendLine(payload);
                    return;
                }

                // 如果是对象且包含 stdout / stderr
                if (typeof payload === 'object') {
                    if ('stdout' in payload && payload.stdout) {
                        outputChannel.append(payload.stdout);
                    }
                    if ('stderr' in payload && payload.stderr) {
                        outputChannel.appendLine(`[错误输出]:\n${payload.stderr}`);
                    }
                    if (!('stdout' in payload) && !('stderr' in payload)) {
                        outputChannel.appendLine(JSON.stringify(payload, null, 2));
                    }
                }
            }

            // 处理 MCP 标准返回结构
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
    const port = getMcpServerPort();
    statusBarItem.text = `$(rocket) Oxpecker [:${port} ${isConnected ? '已连' : '断开'}]`;
    statusBarItem.tooltip = `Rhino MCP 端口: ${port} (${isConnected ? '已连接' : '未连接'})\n点击打开控制面板`;
    statusBarItem.show();
}

// ==========================================
// 3. 插件生命周期与命令
// ==========================================

export function activate(context: vscode.ExtensionContext) {
    outputChannel = vscode.window.createOutputChannel("Oxpecker");

    statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    statusBarItem.command = 'oxpecker.showMenu';
    context.subscriptions.push(statusBarItem);

    // 监听端口配置变更
    context.subscriptions.push(
        vscode.workspace.onDidChangeConfiguration(async (e) => {
            if (e.affectsConfiguration('oxpecker.mcpPort')) {
                await checkRhinoConnection();
            }
        })
    );

    // 启动时自动探测一次环境
    const envs = scanRhinoPythonEnvironments();
    if (envs.length > 0) {
        syncToPythonExtension(envs[0]);
    }
    updateStatusBar(false);
    checkRhinoConnection();

    // 命令 1: 运行代码/选区 (Ctrl+R / Cmd+R)
    const runCommand = vscode.commands.registerCommand('oxpecker.run', async () => {
        let editor = vscode.window.activeTextEditor;

        // 检查当前 editor 是否是真正的代码文件
        const isCodeEditor = (ed: vscode.TextEditor | undefined) => {
            if (!ed) return false;
            const doc = ed.document;
            if (doc.uri.scheme === 'output' || doc.fileName.includes('extension-output')) return false;
            return doc.languageId === 'python' || doc.languageId === 'csharp';
        };

        // 如果当前聚焦的不是代码（例如正聚焦在日志输出面板），自动从可见编辑器中寻找最近的代码文件
        if (!isCodeEditor(editor)) {
            const fallbackEditor = vscode.window.visibleTextEditors.find(ed => isCodeEditor(ed));
            if (fallbackEditor) {
                editor = fallbackEditor;
            }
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

    // 命令 2: 修改端口
    const setPortCommand = vscode.commands.registerCommand('oxpecker.setPort', async () => {
        const currentPort = getMcpServerPort().toString();
        const input = await vscode.window.showInputBox({
            title: "设置 Rhino MCP 端口",
            prompt: "请输入 Rhino 终端显示的端口号 (如 10501)",
            value: currentPort
        });

        if (input) {
            const newPort = parseInt(input, 10);
            if (!isNaN(newPort) && newPort > 0 && newPort <= 65535) {
                await vscode.workspace.getConfiguration('oxpecker').update('mcpPort', newPort, vscode.ConfigurationTarget.Global);
                vscode.window.showInformationMessage(`端口已切换为 ${newPort}，正在测试连接...`);
                await checkRhinoConnection();
            }
        }
    });

    // 命令 3: 控制面板菜单
    const showMenuCommand = vscode.commands.registerCommand('oxpecker.showMenu', async () => {
        const port = getMcpServerPort();
        const items: vscode.QuickPickItem[] = [
            {
                label: '$(refresh) 测试/重新连接',
                description: `http://127.0.0.1:${port}/`,
                detail: '检查当前端口与 Rhino MCP Server 通信是否正常'
            },
            {
                label: '$(plug) 设置端口号',
                description: `当前端口: ${port}`,
                detail: '同步 Rhino 终端中显示的 MCP 端口号'
            }
        ];

        const selected = await vscode.window.showQuickPick(items, { placeHolder: 'Oxpecker 控制面板' });
        if (!selected) return;

        if (selected.label.includes('测试/重新连接')) {
            const ok = await checkRhinoConnection();
            if (ok) vscode.window.showInformationMessage(`成功连接至端口 ${port}！`);
            else vscode.window.showErrorMessage(`无法连接至端口 ${port}，请确认 Rhino 端已开启 MCP 服务`);
        } else if (selected.label.includes('设置端口号')) {
            vscode.commands.executeCommand('oxpecker.setPort');
        }
    });

    context.subscriptions.push(runCommand, setPortCommand, showMenuCommand);
}

export function deactivate() {
    outputChannel?.dispose();
    statusBarItem?.dispose();
}