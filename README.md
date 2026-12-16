# A8 IDE

A8 IDE 是面向 macOS、Windows 和 Ubuntu 的桌面开发工具。打开一个项目文件夹，就可以在同一个窗口里编辑代码、运行命令、查看 Git 变更，并使用 Codex、Claude Code 等 AI 编码工具。

[官网下载 A8 IDE](https://www.aiba.chat/#download) · [A8 会员套餐](https://www.aiba.chat/#packages) · [使用文档](https://www.aiba.chat/docs)

![A8 IDE 在 macOS 上打开 TypeScript 示例项目，左侧是文件树，中间是代码编辑器，右侧是 Codex 会话，下方是终端运行结果](docs/screenshots/workbench.jpg)

## 主要功能

- **项目与编辑器。** 新建、打开或克隆项目。使用文件树、多文件标签和全文搜索定位代码，编辑时可查找替换并自动保存，支持 Markdown、HTML 和常见图片格式预览。
- **集成终端。** 在项目目录运行命令，使用标签和分屏同时查看多个终端。运行项目文件时使用本机安装的语言工具链。
- **Git 工作流。** 查看文件变更与差异，暂存、取消暂存和提交，在编辑器里定位需要检查的文件。
- **AI 编码。** 从「CLI 插件」安装或接入 Codex、Claude Code、Kimi Code、OpenCode、Qwen Code 等工具，再在右侧「AI 对话」中选择客户端。也可以在编辑器内发起包含当前文件或选中代码的编码请求。
- **模型配置。** 使用 CLI 自身的登录和模型设置，或让兼容的 CLI 使用 A8 IDE 管理的供应商与模型。模型切换行为因平台和 CLI 而异，详见各平台文档。

![A8 IDE 的 CLI 插件页面，展示 Codex、Claude Code、Kimi Code 和 OpenCode 的安装状态](docs/screenshots/cli-plugins.jpg)

## 安装

从 A8 官网选择对应平台的官方安装包。开发者也可以按下表从源码构建。 [官方下载](https://www.aiba.chat/#download)

| 平台 | 支持的系统 | 安装包 | 从源码构建 |
| --- | --- | --- | --- |
| macOS | Monterey 12.3 及以上，Apple 芯片或 Intel | `.dmg` | [macOS 构建与打包](macos/README.md) |
| Windows | Windows 11 x64 | `Setup.exe` | [Windows 构建与打包](windows/README.md#构建和测试) |
| Ubuntu | Ubuntu 24.04 LTS x86_64 | `.deb` | [Ubuntu 构建与打包](windows/README.md#ubuntu-2404-lts-x86_64) |

## 快速上手

1. 启动 A8 IDE，选择「打开项目文件夹」并选中你的代码目录，也可以从欢迎页新建项目或克隆 Git 仓库。
2. 在左侧「资源管理器」打开文件，在「终端」运行项目，在「源代码管理」检查变更。
3. 要使用 AI 编码，在「CLI 插件」确认所需客户端已安装，然后从右侧「AI 对话」的下拉菜单选择它。

编辑器、终端和 Git 可以在本机使用，无需登录 A8。使用 AI 时，可以沿用已安装 CLI 的配置，也可以登录 A8 自动同步账号可用的模型，或从「模型配置」添加自己的供应商并填写 API 地址和所需的 API Key。为支持该供应商协议的 CLI 选择模型后，打开「使用 IDE 模型」。

### A8 账号与会员

在桌面端点击右上角头像，选择「登录」，在浏览器完成授权后返回 A8 IDE。登录后可使用账号下可用的 A8 模型。需要升级时，可在官网查看会员套餐并使用同一个 A8 账号购买。 [查看会员套餐](https://www.aiba.chat/#packages)

## 本地开发

从仓库根目录运行以下命令。

**macOS** 需要 Xcode Command Line Tools。

```sh
zsh macos/build.sh
open "macos/build/A8 IDE.app"
```

**Windows 和 Ubuntu** 使用 Node.js 24 和 npm。Ubuntu 的系统依赖见[平台文档](windows/README.md#ubuntu-2404-lts-x86_64)。

```sh
npm ci --prefix windows
npm start --prefix windows
```

`macos/` 包含 Swift、AppKit 和 WebKit 桌面入口，以及三平台共用的工作台界面。`windows/` 包含 Windows 和 Ubuntu 共用的 Electron 桌面入口、测试和打包配置。

欢迎在 [GitHub Issues](https://github.com/aiba-a8/a8-ide/issues) 反馈问题或建议。报告问题时请附上操作系统、应用版本和复现步骤。

## 许可证

A8 IDE 桌面端项目代码采用 [MIT 许可证](LICENSE)。随附的第三方代码和资源适用各自的许可证，详见[第三方软件许可](THIRD_PARTY_NOTICES.md)。
