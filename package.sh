#!/bin/zsh
set -euo pipefail
cd "${0:A:h}"

usage() {
  print -r -- '用法：zsh package.sh [all|mac-arm64|mac-x64|windows-x64|ubuntu-x64]'
  print -r -- 'all 在 macOS 上打包两个 macOS 版本和 Windows 版本。ubuntu-x64 在 Linux x86_64 上单独构建。'
}

package_ubuntu() {
  if [[ "$(uname -s)" != Linux || "$(uname -m)" != x86_64 ]]; then
    print -u2 -r -- '请在 Linux x86_64 环境运行 ubuntu-x64 打包。'
    return 1
  fi
  npm ci --prefix windows
  npm run package:ubuntu --prefix windows
}

package_windows() {
  print -r -- '安装 Windows x64 打包依赖…'
  npm ci --prefix windows --os=win32 --cpu=x64
  print -r -- '生成 Windows x64 安装包…'
  npm run package --prefix windows
}

if (( $# > 1 )); then
  usage >&2
  exit 2
fi

case "${1-all}" in
  all)
    A8_BUILD_ARCH=arm64 zsh macos/package.sh
    A8_BUILD_ARCH=x86_64 zsh macos/package.sh
    package_windows
    ;;
  mac-arm64) A8_BUILD_ARCH=arm64 zsh macos/package.sh ;;
  mac-x64) A8_BUILD_ARCH=x86_64 zsh macos/package.sh ;;
  windows-x64) package_windows ;;
  ubuntu-x64) package_ubuntu ;;
  --help|-h) usage ;;
  *) usage >&2; exit 2 ;;
esac
