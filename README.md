# Oxpecker - Rhino Script Runner for VS Code (Python & C#)
[![AI-Generated](https://img.shields.io/badge/Powered%20by-Gemini%203.1%20Pro-4285F4?logo=google&logoColor=white)](https://deepmind.google/technologies/gemini/)

<p align="center">
  <img src="media/icon.png" width="128" height="128" alt="Oxpecker Logo" />
</p>

<p align="center">
  <strong>基于 Model Context Protocol (MCP) 的新一代 VS Code ⇄ Rhino 8/9 实时交互与脚本运行环境</strong>
</p>

## ✨ 核心特性

- **🚀 零配置极速连接**：只需在 Rhino 中开启 MCP 服务，VS Code 瞬间建立稳定连接，支持并发端口扫描多开切换。
- **🧠 完美代码补全**：自动探测 Rhino 8 (`py39-rh8`) 和 Rhino 9 (`py313-rh9`) 环境，**自动下载并安装官方 Rhino-stubs**，Pylance 智能提示瞬间拉满。
- **🛡️ 纯净工作区隔离**：独创“Rhino 模式”开关，开启时自动注入 Rhino 底层 `extraPaths`，关闭时立刻清理，绝不污染普通的 Python 开发环境。
- **⚡ 极速代码热执行**：支持运行整个脚本文件或选中的代码片段，支持 Python 和 C#，完美捕获并打印 Rhino 输出及错误 Traceback。

## ⚡ 核心原理

本插件通过 HTTP POST 向 Rhino 官方 MCP Server 发送标准 JSON-RPC 请求，调用 `run_python` 或 `run_csharp` 工具，将代码直接注入 Rhino 内存空间运行，并在 VS Code 输出面板实时返回执行结果。

在运行 Python 脚本前，插件会自动注入路径引导（Bootstrap）：
1. 自动将当前工作目录（CWD）切换至脚本所在目录，防止写入系统保护目录导致无权限报错。
2. 自动绑定 `__file__` 变量，支持脚本同级相对路径读写与模块 `import`。

## 🚀 使用步骤

1. **Rhino 端**：
   - 在命令行输入 `PackageManager` 并回车。
   - 在搜索框中输入 `Rhino-MCP-Platform`。
   - 找到插件后点击 **Install** 进行安装。
   - 启动 Rhino 8/9，运行命令启动 MCP 服务（例如 `MCPStatus`），默认监听端口通常为 `10500` 或 `10501`。
2. **VS Code 端**：
   - 点击左下角状态栏 `$(plug) Oxpecker [休眠]` 图标，在弹出的控制面板中选择 **开启 Rhino 模式**；
   - 插件将自动探测本机的 Rhino 环境，如果有多个（如 8 和 9），会提示选择。
   - **首次使用会自动在后台下载并配置官方代码补全库，获得极致开发体验！**
3. **运行代码**：
   - 打开 `.py` 或 `.cs` 脚本，点击编辑器右上角 **Oxpecker 运行图标** `$(rocket)`；
   - 或使用快捷键 `Ctrl + R` (macOS: `Cmd + R`) 运行全文或选区代码。

## 🛠️ 构建与打包

本项目采用 `esbuild` 进行极速构建，剔除了无用的开发依赖，最终安装包体积仅为 **~50KB**。

```bash
# 安装依赖
npm install

# 编译构建
npm run build

# 打包生成 .vsix 安装包至 release 目录
npm run vsix
```

## ⚙️ 配置项 (Settings)

可通过 VS Code 工作区 设置 (Settings) 或左下角控制面板管理：

- `oxpecker.enableRhinoMode: (核心开关) 是否在当前工作区激活 Rhino Python 开发模式并自动注入补全路径。
- `oxpecker.mcpPort: Rhino MCP Server 默认监听端口（动态扫描时作为回退参考）。



## 📄 开源许可 (License)

本项目遵循 [MIT License](LICENSE.txt) 开源协议。


## 🤖 AI 声明 (AI Disclosure)

本项目（包括插件核心代码架构、多开环境动态扫描、环境探测切换机制、Pylance 环境自动化注入逻辑以及相关工程构建配置）由 Gemini 3.1 Pro（模型标识：gemini-3.1-pro-preview）辅助构思、重构与生成，并由人工开发者进行系统测试与高度工程化验证。

This project (including core architecture, dynamic port scanning, environment detection & switching mechanism, Pylance automated injection logic, and optimal build tooling) was generated and engineered with the assistance of Gemini 3.1 Pro (technical ID: gemini-3.1-pro-preview), and tested/verified extensively for modern Rhino 8/9 workflows.