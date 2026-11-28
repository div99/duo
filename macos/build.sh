#!/bin/bash
# Builds DUO.app in the project folder.
set -e
cd "$(dirname "$0")/.."
ROOT="$PWD"
APP="$ROOT/DUO.app"

if ! xcrun --find swiftc >/dev/null 2>&1; then
  echo "Apple Command Line Tools are missing: xcode-select --install"
  exit 1
fi

rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
xcrun swiftc -O macos/main.swift -o "$APP/Contents/MacOS/DUO"
cp macos/DUO.icns "$APP/Contents/Resources/DUO.icns"
cp macos/Info.plist "$APP/Contents/Info.plist"
# The app remembers where DUO is, so it can be moved anywhere.
plutil -insert DUOPath -string "$ROOT" "$APP/Contents/Info.plist"
codesign --force --sign - "$APP"

echo "Done: $APP"
