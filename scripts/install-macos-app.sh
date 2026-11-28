#!/bin/bash
set -euo pipefail
REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
APP_PATH="${JOBD_APP_PATH:-$HOME/Applications/jobd.app}"
BUILD_DIR="$(mktemp -d "${TMPDIR:-/tmp}/jobd-app.XXXXXX")"
cleanup() {
  if [[ -d "$BUILD_DIR/previous.app" && ! -e "$APP_PATH" ]]; then
    mv "$BUILD_DIR/previous.app" "$APP_PATH"
  fi
  rm -rf "$BUILD_DIR"
}
trap cleanup EXIT
BUNDLE="$BUILD_DIR/jobd.app"
mkdir -p "$BUNDLE/Contents/MacOS" "$BUNDLE/Contents/Resources" "$BUILD_DIR/AppIcon.iconset"
xcrun swiftc -swift-version 5 -O -framework AppKit -framework WebKit "$REPO_DIR/macos/main.swift" -o "$BUNDLE/Contents/MacOS/jobd"
cp "$REPO_DIR/macos/Info.plist" "$BUNDLE/Contents/Info.plist"
xcrun swift "$REPO_DIR/macos/icon.swift" "$BUILD_DIR/icon.png"
for size in 16 32 128 256 512; do
  sips -z "$size" "$size" "$BUILD_DIR/icon.png" --out "$BUILD_DIR/AppIcon.iconset/icon_${size}x${size}.png" >/dev/null
  double=$((size * 2))
  sips -z "$double" "$double" "$BUILD_DIR/icon.png" --out "$BUILD_DIR/AppIcon.iconset/icon_${size}x${size}@2x.png" >/dev/null
done
iconutil -c icns "$BUILD_DIR/AppIcon.iconset" -o "$BUNDLE/Contents/Resources/AppIcon.icns"
codesign --force --sign - "$BUNDLE"
if [[ -e "$APP_PATH" ]]; then
  bundle_id=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$APP_PATH/Contents/Info.plist")
  [[ "$bundle_id" == "local.jobd.dashboard" ]] || { echo "別のアプリが存在します: $APP_PATH" >&2; exit 1; }
  if pgrep -f "^$APP_PATH/Contents/MacOS/jobd$" >/dev/null; then
    echo "jobdアプリを終了してから、再実行してください。daemonの停止は不要です。" >&2
    exit 1
  fi
  mv "$APP_PATH" "$BUILD_DIR/previous.app"
fi
mkdir -p "$(dirname "$APP_PATH")"
if ! cp -R "$BUNDLE" "$APP_PATH"; then
  rm -rf "$APP_PATH"
  exit 1
fi
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$APP_PATH"
mdimport "$APP_PATH"
printf 'インストールしました: %s\n' "$APP_PATH"
