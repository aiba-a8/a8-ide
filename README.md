# A8 IDE

A8 IDE 是面向 macOS、Windows 和 Ubuntu 的桌面开发工具，提供项目编辑器、集成终端、Git 和 AI CLI 集成。

| 平台 | 构建说明 |
| --- | --- |
| macOS 12.3 及以上 | [macOS 构建与打包](macos/README.md) |
| Windows 11 x64 | [Windows 构建与打包](windows/README.md#构建和测试) |
| Ubuntu 24.04 LTS x86_64 | [Ubuntu 构建与打包](windows/README.md#ubuntu-2404-lts-x86_64) |

macOS 使用 Swift、AppKit 和 WebKit。Windows 和 Ubuntu 使用 Electron，并复用 `macos/` 中的工作台资源。

编辑器、终端和 Git 可在本机使用。A8 账号登录、积分和默认模型供应商使用 A8 在线服务。也可配置自己的模型供应商或接入已安装的 AI CLI。当前仓库涵盖桌面端。

## 许可证

A8 IDE 桌面端项目代码采用 [MIT 许可证](LICENSE)。随附的第三方代码和资源适用各自的许可证，详见[第三方软件许可](THIRD_PARTY_NOTICES.md)。
