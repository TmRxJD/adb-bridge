# Optional macOS export bridge launcher

Source-only recipe for a dedicated application identity. The December Mac setup
uses this parent-process pattern: launchd starts the application executable, which
starts the existing Node bridge, forwards shutdown signals and waits for it.
macOS attributes protected official-export reads to the application. Full Disk
Access and successful reads were verified across process restarts; no reboot
test was performed. This review recipe generalizes the original machine-specific
entry path at compile time. No application binary or credentials are distributed.

## Build and permission

Use Node.js 20 or newer. Prefer the stable entry path inside the global npm
prefix, printed by `npm root -g`, so reinstalling adb-bridge updates the
package at the path the existing app already uses. Build outside the checkout
and replace the sample entry path below. The macOS installer also places these
sources in `/usr/local/share/adb-bridge/installer/macos-export-bridge`.

```sh
app="$HOME/Applications/Tower Export Bridge.app"
mkdir -p "$app/Contents/MacOS"
cp installer/macos-export-bridge/Info.plist "$app/Contents/Info.plist"
xcrun clang -Wall -Wextra -Werror -Os \
  '-DBRIDGE_ENTRY_PATH="/absolute/bridge/bin/adb-bridge.js"' \
  installer/macos-export-bridge/launcher.c \
  -o "$app/Contents/MacOS/TowerExportBridge"
codesign --sign - --identifier io.github.tmrxjd.tower-export-bridge \
  --requirements '=designated => identifier "io.github.tmrxjd.tower-export-bridge"' "$app"
codesign --verify --strict "$app"
```

This is a local ad-hoc signature, not a notarized Developer ID release. The
launcher defaults to `/opt/homebrew/bin/node`; define `NODE_EXECUTABLE` at build
time for another installation. The stable application identity separates its
permission from Homebrew's versioned Node paths. Do not replace an existing app
without retaining a rollback copy and reviewing its current permission.

The user must explicitly approve **Tower Export Bridge** in System Settings >
Privacy & Security > Full Disk Access. That permission is broader than access
to one export. Do not edit TCC databases, reset privacy settings or automate
approval. Raw Node was not selectable in the tested Mac's Full Disk Access
picker; selecting it did not create a persistent grant.

## Use with the existing service

Back up the existing LaunchAgent. Change only its `ProgramArguments` to the
absolute `Tower Export Bridge.app/Contents/MacOS/TowerExportBridge` executable.
Keep the existing working directory, log paths, environment and service label.
If configured, `ADB_BRIDGE_TOWER_EXPORT_PATH` must refer to the official
`tool_export.json`, never a private save. Reload only that bridge service after
user approval; do not launch a second daemon or touch the game.

Verify the file watcher attaches and an authorized Upload now succeeds, then
restart the bridge and verify again. Keep the app path/identity stable. Permission
can still require reapproval after removal, revocation or OS policy changes.
Rollback restores the backed-up LaunchAgent; it may restore the original blocked
read behavior too. No game state or live cloud configuration is changed by this
recipe. Thirty-minute polling and user opt-ins remain controlled by the bridge.
