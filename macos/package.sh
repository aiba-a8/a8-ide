#!/bin/zsh
set -euo pipefail
cd "${0:A:h}"

work="$(mktemp -d "${TMPDIR:-/tmp}/a8-package.XXXXXX")"
trap 'rm -rf -- "$work"' EXIT
stage="$work/stage"
app="$stage/A8 IDE.app"
mkdir -p "$work/update"
output="${A8_PACKAGE_OUTPUT_DIR:-$PWD/build}"
sparkle_dir="${A8_SPARKLE_DIR:-}"
update_base_url="${A8_UPDATE_BASE_URL:-}"
if [[ -n "$sparkle_dir$update_base_url" ]]; then
  : "${A8_SPARKLE_DIR:?请指定 Sparkle SDK 目录}"
  : "${A8_UPDATE_BASE_URL:?请指定更新文件的 HTTPS 发布目录}"
  : "${A8_CODESIGN_IDENTITY:?请指定 Developer ID Application 签名身份}"
  : "${A8_NOTARY_PROFILE:?请指定 Apple 公证的 notarytool 钥匙串配置}"
  print -r -- "检查 Sparkle 更新签名密钥…"
  if ! A8_UPDATE_PUBLIC_KEY="$("$sparkle_dir/bin/generate_keys" --account com.a8.ide -p)"; then
    print -u2 -r -- '无法读取 A8 IDE 的 Sparkle 更新签名密钥。首次打包请运行：'
    print -u2 -r -- "  \"$sparkle_dir/bin/generate_keys\" --account com.a8.ide"
    exit 1
  fi
  export A8_UPDATE_PUBLIC_KEY
fi

# Pack a fresh bundle in staging so the development app can keep running.
print -r -- "编译 macOS ${A8_BUILD_ARCH:-$(uname -m)}…"
A8_BUILD_APP_PATH="$app" zsh ./build.sh

ln -s /Applications "$stage/Applications"
version="$(plutil -extract CFBundleVersion raw "$app/Contents/Info.plist")"
arch="$(lipo -archs "$app/Contents/MacOS/A8IDE")"
filename="A8-IDE-${version}-${arch}.dmg"
image="$work/update/$filename"
destination="$output/$filename"
mkdir -p "$output"
if [[ -e "$destination" ]]; then
  print -u2 "安装包已存在：$destination"
  exit 1
fi

print -r -- "生成 $filename…"
hdiutil create -volname "A8 IDE" -srcfolder "$stage" -fs HFS+ -format UDZO "$image"
if [[ -n "$sparkle_dir" ]]; then
  codesign --force --sign "$A8_CODESIGN_IDENTITY" --timestamp "$image"
  print -r -- "提交 $filename 给 Apple 公证并等待结果…"
  xcrun notarytool submit "$image" --keychain-profile "$A8_NOTARY_PROFILE" --wait
  xcrun stapler staple "$image"
  feed="appcast-$arch.xml"
  "$sparkle_dir/bin/generate_appcast" --account com.a8.ide --maximum-deltas 0 \
    --download-url-prefix "${update_base_url%/}/" -o "$work/update/$feed" "$work/update"
  "$sparkle_dir/bin/sign_update" --account com.a8.ide --verify "$work/update/$feed"
fi
hdiutil verify "$image"
mv "$image" "$destination"
print -r -- "安装包：$destination"
if [[ -n "$sparkle_dir" ]]; then
  mv "$work/update/$feed" "$output/$feed"
  print -r -- "更新清单：$output/$feed"
fi
