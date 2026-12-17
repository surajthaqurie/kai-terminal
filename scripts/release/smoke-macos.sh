#!/usr/bin/env bash
# Installer smoke test for the macOS disk image (CI2-02), on a GitHub-hosted macOS runner.
#
#   scripts/release/smoke-macos.sh <kai_<version>_<arch>.dmg> <expected version> [--require-signature]
#
# Uses the real release artifact, treated as a download (quarantine flag set), and checks:
#   1. with --require-signature: the DMG is signed, notarized and stapled, and Gatekeeper
#      accepts it as "Notarized Developer ID";
#   2. it mounts read-only and holds kai.app with the expected version;
#   3. "install": the app is copied out of the image, as a user drags it to Applications
#      (into a private Applications folder, so a Mac running this never loses its own Kai);
#   4. with --require-signature: the installed app (and its bundled Node.js) verify, the app
#      is stapled and Gatekeeper accepts it as "Notarized Developer ID";
#   5. `kai --version` reports exactly the expected version, and the bundled Node.js runs;
#   6. the app starts (through LaunchServices when signed, so Gatekeeper decides exactly as
#      for a user), shows an on-screen window and keeps running;
#   7. it quits, the image detaches, the app is removed and no Kai process is left.
set -euo pipefail

DMG_IN="${1:?disk image}"
VERSION="${2:?expected version}"
REQUIRE=0
[ "${3:-}" = "--require-signature" ] && REQUIRE=1
WINDOW_TIMEOUT="${KAI_SMOKE_WINDOW_TIMEOUT:-90}"
STAY_UP_SECONDS="${KAI_SMOKE_STAY_UP:-10}"

WORK="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/kai-smoke-macos.XXXXXX")"
MOUNT="$WORK/mnt"
APPS="$WORK/Applications"
APP_PID=""
cleanup() {
  [ -n "$APP_PID" ] && kill -9 "$APP_PID" 2>/dev/null || true
  hdiutil detach "$MOUNT" -quiet 2>/dev/null || hdiutil detach "$MOUNT" -force -quiet 2>/dev/null || true
  rm -rf "$WORK"
}
trap cleanup EXIT
step() { printf '\n==> %s\n' "$*"; }
fail() {
  printf '\nSMOKE TEST FAILED (dmg, %s): %s\n' "$(basename "$DMG_IN")" "$*" >&2
  if [ -s "$WORK/app.log" ]; then
    printf -- '--- app output (last 60 lines) ---\n' >&2
    tail -n 60 "$WORK/app.log" >&2
  fi
  exit 1
}
assess() { # <type> <path> [extra spctl args]: Gatekeeper must accept it as Notarized Developer ID
  local type="$1" path="$2" out
  shift 2
  out="$(spctl --assess --type "$type" "$@" --verbose=4 "$path" 2>&1)" || { echo "$out"; fail "Gatekeeper rejects $(basename "$path")"; }
  echo "$out"
  echo "$out" | grep -q 'source=Notarized Developer ID' || fail "$(basename "$path") is not accepted as Notarized Developer ID"
}

[ -f "$DMG_IN" ] || fail "disk image not found: $DMG_IN"
# As a browser would leave it: a copy with the quarantine flag.
DMG="$WORK/$(basename "$DMG_IN")"
cp "$DMG_IN" "$DMG"
xattr -w com.apple.quarantine "0081;$(printf '%x' "$(date +%s)");Safari;" "$DMG"

step "1. Disk image signature"
if [ "$REQUIRE" -eq 1 ]; then
  codesign --verify --strict --verbose=2 "$DMG" || fail "the disk image's signature does not verify"
  xcrun stapler validate "$DMG" || fail "no notarization ticket is stapled to the disk image"
  assess open "$DMG" --context context:primary-signature
else
  codesign --verify "$DMG" 2>/dev/null && echo "signed" || echo "unsigned (signing not required for this build)"
fi

step "2. Mount"
mkdir -p "$MOUNT"
hdiutil attach -nobrowse -readonly -noautoopen -mountpoint "$MOUNT" "$DMG" >/dev/null || fail "the disk image does not mount"
SRC="$(find "$MOUNT" -maxdepth 1 -name '*.app' -print | head -n 1)"
[ -n "$SRC" ] || fail "no .app in the disk image"
echo "found $(basename "$SRC")"
shown="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$SRC/Contents/Info.plist")"
[ "$shown" = "$VERSION" ] || fail "the app's version is '$shown', expected '$VERSION'"
[ -L "$MOUNT/Applications" ] && echo "Applications link present"

step "3. Install (copy out of the image)"
mkdir -p "$APPS"
ditto "$SRC" "$APPS/$(basename "$SRC")" # ditto keeps the quarantine flag, as Finder does
APP="$APPS/$(basename "$SRC")"
EXE_NAME="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$APP/Contents/Info.plist")"
EXE="$APP/Contents/MacOS/$EXE_NAME"
NODE_BIN="$APP/Contents/Resources/resources/node/node"
[ -x "$EXE" ] || fail "the app's executable is missing: $EXE"
[ -x "$NODE_BIN" ] || fail "the bundled Node.js is missing: $NODE_BIN"
hdiutil detach "$MOUNT" -quiet || hdiutil detach "$MOUNT" -force -quiet

step "4. App signature and notarization"
if [ "$REQUIRE" -eq 1 ]; then
  codesign --verify --deep --strict --verbose=2 "$APP" || fail "the app's signature does not verify"
  codesign --verify --strict "$NODE_BIN" || fail "the bundled Node.js is not signed"
  # Read all the output before searching it: `grep -q` on a pipe exits at the first match, and with
  # pipefail the writer's broken pipe would then fail the check.
  entitlements="$(codesign -d --entitlements - "$NODE_BIN" 2>/dev/null)" || fail "the entitlements of the bundled Node.js could not be read"
  grep -q 'com.apple.security.cs.allow-jit' <<<"$entitlements" ||
    fail "the bundled Node.js lacks its JIT entitlement"
  xcrun stapler validate "$APP" || fail "no notarization ticket is stapled to the app"
  assess execute "$APP"
else
  codesign --verify --deep --strict "$APP" 2>/dev/null && echo "signed" || echo "unsigned (signing not required for this build)"
  # An unsigned build would be stopped by Gatekeeper's dialog: launch it as a developer would.
  xattr -dr com.apple.quarantine "$APP"
fi

step "5. kai --version and the bundled Node.js"
set +e
out="$(HOME="$WORK/home" "$EXE" --version 2>&1)"
set -e
echo "$out"
printf '%s\n' "$out" | grep -qx "kai-desktop $VERSION" || fail "expected 'kai-desktop $VERSION'"
"$NODE_BIN" -e 'console.log("bundled Node.js " + process.version)' || fail "the bundled Node.js does not run"

step "6. Launch the GUI"
if [ "$REQUIRE" -eq 1 ]; then
  # LaunchServices, quarantine intact: exactly the path a downloaded app takes.
  open -n "$APP" --stdout "$WORK/app.log" --stderr "$WORK/app.log" || fail "LaunchServices refused to open the app"
  for _ in $(seq 1 60); do APP_PID="$(pgrep -f "^$EXE" | head -n 1 || true)"; [ -n "$APP_PID" ] && break; sleep 0.5; done
else
  "$EXE" >"$WORK/app.log" 2>&1 &
  APP_PID=$!
fi
[ -n "$APP_PID" ] || fail "the app did not start"
echo "running as pid $APP_PID"
# Window owners are readable without the Screen Recording permission (window titles are not).
cat >"$WORK/windows.swift" <<'SWIFT'
import CoreGraphics
let pid = Int32(CommandLine.arguments[1])!
let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []
print(list.filter { ($0[kCGWindowOwnerPID as String] as? Int32) == pid && ($0[kCGWindowLayer as String] as? Int) == 0 }.count)
SWIFT
swiftc -O -o "$WORK/windows" "$WORK/windows.swift" 2>/dev/null || fail "could not build the window probe (swiftc)"
deadline=$((SECONDS + WINDOW_TIMEOUT))
windows=0
while [ "$SECONDS" -lt "$deadline" ]; do
  kill -0 "$APP_PID" 2>/dev/null || fail "the app exited during start-up"
  windows="$("$WORK/windows" "$APP_PID" 2>/dev/null || echo 0)"
  [ "$windows" -gt 0 ] && break
  sleep 1
done
[ "$windows" -gt 0 ] || fail "no on-screen window within ${WINDOW_TIMEOUT}s"
echo "on-screen windows: $windows"
sleep "$STAY_UP_SECONDS"
kill -0 "$APP_PID" 2>/dev/null || fail "the app exited within ${STAY_UP_SECONDS}s of showing its window"
echo "still running after ${STAY_UP_SECONDS}s"

step "7. Quit and remove"
kill "$APP_PID" 2>/dev/null || true
for _ in $(seq 1 50); do kill -0 "$APP_PID" 2>/dev/null || break; sleep 0.2; done
kill -9 "$APP_PID" 2>/dev/null || true
APP_PID=""
rm -rf "$APP"
[ ! -e "$APP" ] || fail "the app could not be removed"
left="$(pgrep -fl "$APPS/" || true)"
[ -z "$left" ] || { echo "$left"; fail "Kai processes are still running after removal"; }

printf '\nSMOKE TEST PASSED: %s mounts, installs, %sruns, shows its window and is removed cleanly.\n' \
  "$(basename "$DMG_IN")" "$([ "$REQUIRE" -eq 1 ] && echo 'passes Gatekeeper as Notarized Developer ID, ' || true)"
