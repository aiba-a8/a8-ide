# 第三方软件许可

A8 IDE 桌面端随附以下第三方组件。各组件适用其随附的许可证。

| 组件 | 许可证 | 仓库中的许可文件 |
| --- | --- | --- |
| xterm.js | MIT | [XTERM-LICENSE](macos/vendor/XTERM-LICENSE) |
| xterm.js Fit 插件 | MIT | [ADDON-FIT-LICENSE](macos/vendor/ADDON-FIT-LICENSE) |
| Highlight.js | BSD-3-Clause | [HIGHLIGHT-LICENSE](macos/vendor/HIGHLIGHT-LICENSE) |
| Material Icon Theme | MIT | [LICENSE](macos/vendor/material-file-icons/LICENSE) |

这些文件随工作台资源分发，位于 macOS 应用的 `Contents/Resources/vendor/` 或 Windows 和 Ubuntu 应用的 `resources/workbench/vendor/`。

使用 Sparkle 构建的 macOS 应用会在 `Contents/Resources/Sparkle-LICENSE` 随附 Sparkle 的许可证。

Windows 和 Ubuntu 应用目录中的 `LICENSE.electron.txt` 和 `LICENSES.chromium.html` 对应 Electron 和 Chromium。npm 运行时依赖的许可证随各模块保存在 `resources/app.asar` 中。lazy-val 1.0.5 的 npm 包仅声明了 MIT 许可，应用另行附带其 [MIT 文本和版权声明](windows/licenses/lazy-val-LICENSE)，位于 `resources/npm-licenses/lazy-val-LICENSE`。
