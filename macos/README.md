# A8 IDE macOS

原生 AppKit + WebKit 桌面应用，不依赖 Electron 或 Rust。

## 构建和运行

```sh
zsh macos/build.sh
open "macos/build/A8 IDE.app"
```

需要 macOS Command Line Tools 中的 Swift 编译器。点击「新建项目」，在左侧打开目录选择器，可选择已有目录，也可点击「新建文件夹」后选中新建的目录。在右侧输入项目名称，即可创建并打开空项目。也可点击「打开项目文件夹」选择已有目录。

每次构建成功后会输出 UTC 时间格式的构建号（`YYYYMMDD.HHMMSS`）。在窗口右下角或「A8 IDE → 关于 A8 IDE」可查看当前运行的构建号。

## 打包安装程序

在 Mac 上可以从仓库根目录统一打包。Windows 打包需要 Node.js 24 和 npm。

```sh
zsh package.sh all          # 两个 macOS DMG 和一个 Windows x64 EXE
zsh package.sh mac-arm64    # Apple 芯片 DMG
zsh package.sh mac-x64      # Intel DMG
zsh package.sh windows-x64 # Windows x64 EXE
```

省略参数默认打包全部。DMG 输出到 `macos/build/`，Windows 安装包输出到 `windows/dist/`。

只打包当前芯片架构的 macOS 版本时，也可以在仓库根目录执行：

```sh
zsh macos/package.sh
```

脚本用 macOS 自带工具生成 `macos/build/A8-IDE-<构建号>-<架构>.dmg`。镜像内有 A8 IDE 和「应用程序」快捷方式。打包默认连接 `https://www.aiba.chat`，可通过 `A8_ACCOUNT_SIGN_IN_URL` 和 `A8_PROVIDER_BASE_URL` 覆盖。

安装包支持 macOS Monterey 12.3 及以上。Intel Mac 使用 `x86_64` 安装包，Apple 芯片 Mac 使用 `arm64` 安装包。默认使用当前构建进程的架构，也可以在同一台 Mac 上指定目标架构交叉打包。

```sh
A8_BUILD_ARCH=x86_64 zsh macos/package.sh
A8_BUILD_ARCH=arm64 zsh macos/package.sh
```

`macos/build.sh` 同样接受 `A8_BUILD_ARCH`。

这个命令生成未经 Developer ID 签名和 Apple 公证的测试包。从官网下载后，首次打开时 macOS 可能要求用户在「隐私与安全性」中手动确认。

## 应用内更新

默认开发构建通过本仓库的 GitHub Releases 检查版本，只提供发布页链接。可通过 `A8_RELEASE_API_URL` 和 `A8_RELEASES_URL` 指定自己的 HTTPS 发布地址。版本提醒识别 `YYYYMMDD.HHMMSS` 格式的标签，也识别带 `v` 前缀的标签。

自建签名更新可在构建时配置 `A8_SPARKLE_DIR`、`A8_UPDATE_BASE_URL` 和 `A8_UPDATE_PUBLIC_KEY`。

## A8 账号登录

未登录时，从右上角头像菜单选择「登录」会打开登录页。开发构建和 DMG 打包共用 [`A8Defaults.plist`](A8Defaults.plist)，登录页默认为 `https://www.aiba.chat/a8/sign-in`，A8 IDE 系统默认供应商为 `https://www.aiba.chat/v1`。构建时可以用环境变量覆盖，例如连接本地服务：

```sh
A8_ACCOUNT_SIGN_IN_URL="http://localhost:3000/a8/sign-in" \
A8_PROVIDER_BASE_URL="http://localhost:3000/v1" \
zsh macos/build.sh
```

直接从终端启动应用时，同名环境变量优先于打包地址，空值按未设置处理。应用也兼容旧的 `A8_ACCOUNT_ORIGIN`，其优先级低于 `A8_ACCOUNT_SIGN_IN_URL`。远程登录地址需使用 HTTPS，本地开发可使用 `localhost` 或 `127.0.0.1` 的 HTTP 地址。登录页通过 `redirect` 接续同源的 `/a8/authorize`，授权后由应用向 `/api/a8/desktop/token` 换取密钥。

网页登录后点「授权并返回 A8 IDE」。如果浏览器询问是否打开应用，选择允许。等待授权时，再点头像可重新打开授权页。

登录后会使用配置的 API 地址建立或更新由账号管理的 A8 IDE 供应商，并从模型 API 自动导入该账号可见的全部模型。已有账号切换地址后，需要重新登录。可通过 `A8_DEFAULT_MODEL_ID` 指定默认模型，否则优先选择该供应商首个标明支持 Responses 的模型。已有的模型选择在同步时保留。

A8 IDE 供应商按模型声明和当前 CLI 自动匹配协议，同一模型可同时用于 Responses 和 Chat Completions。供应商页显示协议标签，点「同步全部模型」可刷新模型及协议。已有选择在兼容时保留。

第三方供应商可开启「按模型自动匹配协议」。新建供应商默认开启，已有供应商可在编辑时开启。多协议网关填写 OpenAI API 基础地址，模型目录未声明协议时沿用后备协议。

登录后，右上角头像左侧显示可用积分，点击可查看详情。积分来自登录服务的 `GET /api/a8/desktop/account`，打开头像菜单时会刷新。菜单中的「充值」会在浏览器打开个人中心的充值区。「退出」清除本机的 A8 登录和账号管理的供应商。

「问题反馈」在应用内提交问题描述和当前构建号到登录服务。提交成功后会显示反馈编号。new-api 管理员可通过 `GET /api/a8-feedback` 分页查看记录。

「主题」提供跟随系统、暗色、深蓝和亮色，选择保存在本机。右上角头像菜单中的「帮助文档」默认打开 [A8 IDE 官网文档](https://www.aiba.chat/docs)，「联系我们」默认在浏览器打开 [官网文档的联系区](https://www.aiba.chat/docs#contact)。构建时可通过 `A8_HELP_URL` 和 `A8_CONTACT_URL` 指定对应的 HTTPS 地址。

## 模型配置

供应商与模型列表保存在 `~/Library/Application Support/A8 IDE/model-settings.json`，由各窗口共享。
新窗口从本机保存的默认配置开始。「使用 IDE 模型」开关与各 CLI 的模型选择在窗口内生效，关闭窗口后释放。
首次启动新版时会自动迁移旧配置。API Key 保存在同目录下的 `Provider Credentials` 文件夹。

## 文件图标

资源管理器随应用打包 [Material Icon Theme](https://github.com/material-extensions/vscode-material-icon-theme) 5.40.0 的离线图标和映射。许可证见 `vendor/material-file-icons/LICENSE`。如需更新，解压官方 `material-icon-theme` npm 包后，执行 `node macos/update-file-icons.mjs <解压后的 package 目录>`，再重新打包。

## 当前已接通

- 新建、打开和切换本地项目，项目列表保存到本机 UserDefaults
- 文件搜索、读取、编辑、自动保存、新建和移到废纸篓
- Python、Go、JavaScript/Node.js、TypeScript、Swift、Rust、Shell 等语言识别与语法着色，按语言缩进
- Markdown、HTML、SVG、JSON 预览；常见图片格式预览
- 编辑器按文件类型选择语法高亮，并显示当前文件类型和预览状态。离线高亮使用 [Highlight.js](https://github.com/highlightjs/highlight.js)，许可证见 `vendor/HIGHLIGHT-LICENSE`。
- 多文件标签、Command 点击项目内定义与导入路径跳转、返回上一个位置
- 当前文件查找与替换；新建文件夹、重命名文件；Command 快捷键
- 原生 macOS 菜单栏：文件、编辑、选择、查看、转到、运行、终端、窗口、帮助；菜单项可直接调用对应功能
- 空白编辑区显示“与 AI 对话”（Command + U）和“Editor 内 AI 编码”（Command + I）；编码请求可包含当前文件与选中代码
- 运行当前文件：Python、Go、JavaScript/Node.js、TypeScript、Shell、Swift 在项目终端执行；网页和 Markdown 等打开预览
- 项目全文搜索（Command + Shift + F），结果可按文件与行号跳转
- 项目终端使用 PTY 与离线打包的 xterm.js，支持 zsh/bash、终端标签、拆分、ANSI、交互式输入、调整大小、最大化与关闭
- AI CLI 以插件目录管理：默认启用 Codex，首次运行缺失时自动尝试安装；自动识别本机 Codex、Claude Code、Kimi Code、OpenCode、Qwen Code、Kilo Code 和 Qoder。最左侧菜单的“CLI 插件”页面展示各 CLI 的安装状态（已安装 / 未安装），未安装的可一键安装到用户目录下的 A8 IDE 插件目录，也可接入已有 CLI
- 选定项目后自动在项目目录启动当前 CLI；切换 CLI 时启动对应命令，切回时恢复仍在运行的会话
- macOS 上，在 Codex 标签页打开「使用 IDE 模型」或选择兼容的模型，会应用到当前标签页和本窗口新建的 Codex 会话。关闭开关会切回 Codex 原生配置。A8 等输入框为空且本轮结束后再切换。状态栏显示实际生效的模型来源。
- 支持本地模型转发的会话可直接切换。其他会话会在同一标签页重启 Codex 并恢复可迁移的对话内容。切换确认前暂停发送，失败时可在同一标签页重试。
- 以 IDE 模型启动的 Claude Code、Kimi Code 和 Qwen Code 会话也使用本地模型转发。输入框为空且本轮结束后，可在当前会话切换到支持同一 API 协议的任意已配置模型，IDE 底栏显示当前模型。这三个 CLI 的「使用 IDE 模型」开关决定新会话的启动方式。
- 自定义 Codex 后端、受工作区路由约束的账号和已启动的直连会话沿用原配置。包含供应商专属加密压缩记录的会话会阻止跨供应商切换
- 在 Codex 的 `/resume` 列表或命令中心选中会话。遇到模型供应商不兼容时，IDE 会在当前标签页重启 Codex，用当前模型继续选中的对话。
- AI 输入框支持当前 CLI 的斜杠命令菜单、搜索和最近使用排序；选择命令后由对应 CLI 执行，例如 Codex 的 `/status`
- AI CLI 会话仍通过 macOS `script` 提供伪终端
- 面板拖动调整大小、自定义模型 ID

## macOS 快捷键

A8 IDE 使用 VS Code 的 macOS 默认键位。按 `⇧⌘P` 搜索并执行命令，依次按 `⌘K`、`⌘S` 查看快捷键列表。

| 操作 | 快捷键 |
| --- | --- |
| 打开文件或文件夹、快速打开项目文件 | `⌘O`、`⌘P` |
| 切换到下一个或上一个窗口 | Command + 反引号、Command + Shift + 反引号 |
| 关闭当前文件、恢复最近关闭的文件 | `⌘W`、`⇧⌘T` |
| 关闭全部文件 | `⌘K`、`⌘W` |
| 下一个或上一个编辑器 | `⌃Tab`、`⌃⇧Tab` |
| 当前文件查找、替换 | `⌘F`、`⌥⌘F` |
| 下一个或上一个匹配 | `⌘G`、`⇧⌘G` |
| 全局搜索、转到行、转到定义 | `⇧⌘F`、`⌃G`、`F12` |
| 返回、前进 | `⌃-`、`⌃⇧-` |
| 减少、增加缩进 | `⌘[`、`⌘]` |
| 移动行、复制行、删除行 | `⌥↑/↓`、`⇧⌥↑/↓`、`⇧⌘K` |
| 切换侧栏、打开资源管理器、打开源代码管理 | `⌘B`、`⇧⌘E`、`⌃⇧G` |
| 切换终端、新建终端 | `Ctrl + 反引号`、`Ctrl + Shift + 反引号` |
| 打开 AI 对话、在编辑器内打开 AI 对话 | `⌃⌘I`、`⌘I` |
| 聚焦 AI 对话输入框时新建会话 | `⌘N` |
| 打开 IDE 模型选择器 | `⌥⌘.` |
| 切换 Markdown 预览 | `⇧⌘V` |

## 下一阶段

- 为 AI CLI 会话也接入完整终端渲染与会话恢复
- 从 Provider 获取模型列表，并将模型选择映射到各 CLI 的实际参数
- 更完整的语言服务、Git 状态和会话持久化
- 用语言服务器提供依赖包定义、类型推断、诊断和补全；Git 状态与会话持久化

当前构建是开发版，未签名。终端会在所选项目目录运行用户输入的命令。
