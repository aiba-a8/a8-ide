# A8 IDE for Windows and Ubuntu

Windows 首版目标为 Windows 11 x64。Windows 使用 Electron 和 ConPTY，macOS 使用 Swift、AppKit 和 WebKit。两个版本共用编辑器和工作台界面。

打开 A8 IDE 后，可以新建或打开项目文件夹。集成终端默认使用 Windows PowerShell。源代码管理需要 [Git for Windows](https://gitforwindows.org/) 在 `PATH` 中可用。一键安装 CLI 插件需要 Node.js 和 npm，运行项目文件需要对应语言的解释器或工具链。

## 构建和测试

在 Windows x64 的仓库根目录运行以下命令。构建使用 Node.js 24 和 npm。

```powershell
npm ci --prefix windows
npm test --prefix windows
npm run package --prefix windows
```

安装程序在 `windows/dist/A8-IDE-Windows-<version>-x64-Setup.exe`。开发时可运行 `npm start --prefix windows`。在 macOS 上交叉打包时，安装依赖用 `npm ci --prefix windows --os=win32 --cpu=x64`，以包含 Windows 的原生终端模块。

[Windows desktop 工作流](../.github/workflows/windows.yml)在 Windows x64 上运行测试、打包并上传测试产物。

## 平台差异

- 在 Windows 上，A8 账号凭据和供应商 API Key 使用当前 Windows 用户的系统加密存储。本机项目历史和模型设置按平台保存。
- 工具栏的 IDE 模型开关与模型选择用于当前窗口的新会话。运行中的 CLI 继续使用启动时加载的配置。各窗口共享供应商和模型列表。
- 从此仓库构建的 Windows 安装包默认关闭应用内更新。
- 未配置 Authenticode 时，Windows 可能在运行安装包时显示「未知发布者」或 SmartScreen 提示。

## Ubuntu 24.04 LTS x86_64

Ubuntu 版与 Windows 共用 Electron 工作台。在 Ubuntu 上，集成终端使用当前用户的默认 Shell，运行项目文件需要对应解释器或工具链，CLI 插件安装需要 Node.js 和 npm。账户登录和 API Key 使用桌面系统密钥环。

在 Ubuntu 24.04 x86_64 安装 Node.js 24、npm、Git、`binutils` 和 `xz-utils` 后，从仓库根目录执行以下命令。

```bash
npm ci --prefix windows
npm test --prefix windows
npm run package:ubuntu --prefix windows
sudo apt install ./windows/dist/A8-IDE-Ubuntu-0.1.0-amd64.deb
```

安装后可从应用菜单启动 A8 IDE，或运行 `a8-ide`。更新时安装新版 `.deb`。[Ubuntu desktop 工作流](../.github/workflows/ubuntu.yml)构建、安装并测试软件包，再上传 `.deb`。
