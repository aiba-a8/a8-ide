#!/bin/zsh
set -e
cd "${0:A:h}"
APP="${A8_BUILD_APP_PATH:-build/A8 IDE.app}"
ARCH="${A8_BUILD_ARCH:-$(uname -m)}"
case "$ARCH" in
  arm64|x86_64) ;;
  *)
    print -u2 'A8_BUILD_ARCH 必须是 arm64（Apple 芯片）或 x86_64（Intel）。'
    exit 1
    ;;
esac
# Monterey 12.3 ships the WebKit support used by the workspace's dialogs and layout.
MIN_MACOS="12.3"
SPARKLE_DIR="${A8_SPARKLE_DIR:-}"
UPDATE_BASE_URL="${A8_UPDATE_BASE_URL%/}"
UPDATE_PUBLIC_KEY="${A8_UPDATE_PUBLIC_KEY:-}"
SIGN_IDENTITY="${A8_CODESIGN_IDENTITY:-}"
swift_flags=()
if [[ -n "$SPARKLE_DIR$UPDATE_BASE_URL$UPDATE_PUBLIC_KEY" ]]; then
  if [[ ! -d "$SPARKLE_DIR/Sparkle.framework" || ! "$UPDATE_BASE_URL" =~ '^https://[^/?#@[:space:]]+(/[^?#[:space:]]*)?$' ||
        ! "$UPDATE_PUBLIC_KEY" =~ '^[A-Za-z0-9+/]{43}=$' ]]; then
    print -u2 '启用应用内更新需要 A8_SPARKLE_DIR、HTTPS A8_UPDATE_BASE_URL 和 A8_UPDATE_PUBLIC_KEY。'
    exit 1
  fi
  swift_flags=(-D A8_SPARKLE -F "$SPARKLE_DIR" -framework Sparkle -Xlinker -rpath -Xlinker '@executable_path/../Frameworks')
fi
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp ../LICENSE ../THIRD_PARTY_NOTICES.md "$APP/Contents/Resources/"
python3 make_icns.py A8-Icon.png "$APP/Contents/Resources/A8Icon.icns"
cp index.html "$APP/Contents/Resources/index.html"
cp languages.js "$APP/Contents/Resources/languages.js"
cp file-icons.js "$APP/Contents/Resources/file-icons.js"
cp quick-access.js "$APP/Contents/Resources/quick-access.js"
cp terminal.js "$APP/Contents/Resources/terminal.js"
cp cli-plugins.js "$APP/Contents/Resources/cli-plugins.js"
cp source-control.js source-control.css git-tools.js "$APP/Contents/Resources/"
cp model-manager.js model-manager.css "$APP/Contents/Resources/"
cp themes.css conversation-panel.css conversation-protocol.js conversation-panel.js "$APP/Contents/Resources/"
mkdir -p "$APP/Contents/Resources/vendor"
cp vendor/xterm.js vendor/xterm.css vendor/addon-fit.js vendor/XTERM-LICENSE vendor/ADDON-FIT-LICENSE "$APP/Contents/Resources/vendor/"
cp vendor/highlight.min.js vendor/highlight-dockerfile.min.js vendor/HIGHLIGHT-LICENSE "$APP/Contents/Resources/vendor/"
mkdir -p "$APP/Contents/Resources/vendor/material-file-icons"
cp vendor/material-file-icons/{manifest.js,LICENSE} "$APP/Contents/Resources/vendor/material-file-icons/"
cp -R vendor/material-file-icons/icons "$APP/Contents/Resources/vendor/material-file-icons/"
cp A8-Icon.png "$APP/Contents/Resources/A8-Icon.png"
clang -arch "$ARCH" -mmacosx-version-min="$MIN_MACOS" -O2 -Wall -Wextra ProjectShell.c -o "$APP/Contents/MacOS/ProjectShell"
CLANG_MODULE_CACHE_PATH=/private/tmp/a8-swift-cache swiftc -target "${ARCH}-apple-macos${MIN_MACOS}" -module-cache-path /private/tmp/a8-swift-cache -O -framework AppKit -framework WebKit "${swift_flags[@]}" A8IDE.swift A8AccountAuth.swift CLIPluginManager.swift CodexConversation.swift ConversationStore.swift ConversationProcess.swift DefinitionResolver.swift ProjectSearch.swift GitRepository.swift ModelSettings.swift ProviderCredentialStore.swift ModelCLILaunch.swift CodexModelRouter.swift ProviderModelCatalog.swift PhoneCompanion.swift -o "$APP/Contents/MacOS/A8IDE"
BUILD_VERSION=$(date -u +%Y%m%d.%H%M%S)
cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>com.a8.ide</string>
<key>CFBundleName</key><string>A8 IDE</string>
<key>CFBundleDisplayName</key><string>A8 IDE</string>
<key>CFBundleVersion</key><string>${BUILD_VERSION}</string>
<key>CFBundleExecutable</key><string>A8IDE</string>
<key>CFBundleIconFile</key><string>A8Icon.icns</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleURLTypes</key><array><dict>
<key>CFBundleURLName</key><string>chat.aiba.a8ide</string>
<key>CFBundleURLSchemes</key><array><string>chat.aiba.a8ide</string></array>
</dict></array>
<key>LSMinimumSystemVersion</key><string>${MIN_MACOS}</string>
<key>NSHighResolutionCapable</key><true/>
</dict></plist>
PLIST
ACCOUNT_SIGN_IN_URL="${A8_ACCOUNT_SIGN_IN_URL:-$(plutil -extract A8AccountSignInURL raw A8Defaults.plist)}"
PROVIDER_BASE_URL="${A8_PROVIDER_BASE_URL:-$(plutil -extract A8ProviderBaseURL raw A8Defaults.plist)}"
plutil -insert A8AccountSignInURL -string "$ACCOUNT_SIGN_IN_URL" "$APP/Contents/Info.plist"
plutil -insert A8ProviderBaseURL -string "$PROVIDER_BASE_URL" "$APP/Contents/Info.plist"
plutil -insert A8DefaultModelID -string "${A8_DEFAULT_MODEL_ID:-}" "$APP/Contents/Info.plist"
plutil -insert A8CompanionRelayURL -string "${A8_COMPANION_RELAY_URL:-}" "$APP/Contents/Info.plist"
HELP_URL="${A8_HELP_URL:-$(plutil -extract A8HelpURL raw A8Defaults.plist)}"
plutil -insert A8HelpURL -string "$HELP_URL" "$APP/Contents/Info.plist"
CONTACT_URL="${A8_CONTACT_URL:-$(plutil -extract A8ContactURL raw A8Defaults.plist)}"
plutil -insert A8ContactURL -string "$CONTACT_URL" "$APP/Contents/Info.plist"
plutil -insert A8ReleaseAPIURL -string "${A8_RELEASE_API_URL:-https://api.github.com/repos/aiba-a8/a8-ide/releases/latest}" "$APP/Contents/Info.plist"
plutil -insert A8ReleasesURL -string "${A8_RELEASES_URL:-https://github.com/aiba-a8/a8-ide/releases}" "$APP/Contents/Info.plist"
if [[ -n "$SPARKLE_DIR" ]]; then
  framework="$APP/Contents/Frameworks/Sparkle.framework"
  mkdir -p "$APP/Contents/Frameworks"
  ditto "$SPARKLE_DIR/Sparkle.framework" "$framework"
  cp "$SPARKLE_DIR/LICENSE" "$APP/Contents/Resources/Sparkle-LICENSE"
  plist="$APP/Contents/Info.plist"
  plutil -insert SUFeedURL -string "$UPDATE_BASE_URL/appcast-$ARCH.xml" "$plist"
  plutil -insert SUPublicEDKey -string "$UPDATE_PUBLIC_KEY" "$plist"
  plutil -insert SUEnableAutomaticChecks -bool YES "$plist"
  plutil -insert SUScheduledCheckInterval -integer 86400 "$plist"
  plutil -insert SUAllowsAutomaticUpdates -bool NO "$plist"
  plutil -insert SUVerifyUpdateBeforeExtraction -bool YES "$plist"
  plutil -insert SURequireSignedFeed -bool YES "$plist"
fi

if [[ -n "$SIGN_IDENTITY" ]]; then
  sign=(codesign --force --sign "$SIGN_IDENTITY" --options runtime --timestamp)
  if [[ -n "$SPARKLE_DIR" ]]; then
    for helper in "$framework"/XPCServices/*.xpc "$framework/Autoupdate" "$framework/Updater.app"; do
      "${sign[@]}" --preserve-metadata=entitlements "$helper"
    done
    "${sign[@]}" "$framework"
  fi
  "${sign[@]}" "$APP/Contents/MacOS/ProjectShell"
  "${sign[@]}" "$APP"
  codesign --verify --deep --strict "$APP"
fi
echo "${APP:A} · Build $BUILD_VERSION"
