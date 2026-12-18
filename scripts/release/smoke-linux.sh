#!/usr/bin/env bash
# Installer smoke test for one Linux package, inside a clean container (CI2-02).
#
#   scripts/release/smoke-linux.sh <deb|rpm|appimage> <package file> <expected version>
#
# Runs as root in a fresh distribution image (release.yml, job `smoke`): Ubuntu for the
# .deb, Fedora for the .rpm, Ubuntu for the AppImage. It uses the real release artifact
# and checks, in order:
#   1. the package installs with the distribution's own package manager, which must
#      resolve every runtime dependency the package declares;
#   2. the desktop binary, its bundled Node.js and the bundled CLI are where the
#      package puts them, and no shared library the binary needs is missing;
#   3. `kai --version` reports exactly the expected version;
#   4. the GUI starts on a virtual display, maps its "Kai Terminal" window and keeps
#      running (an app that dies at start-up, or never opens a window, fails);
#   5. the package uninstalls, its files are gone and no Kai process is left.
# On failure it prints the app's own output and the failing step, then exits non-zero. The
# reason is also printed as a GitHub `::error::` annotation (the runner reads workflow commands
# from the container's output), so it shows on the run page and in the API without the log.
# Every command that waits on the network or on the app has a time limit (KAI_SMOKE_*_TIMEOUT):
# a hang fails with the step that hung instead of running into the job's timeout silently.
set -euo pipefail

FORMAT="${1:?format: deb, rpm or appimage}"
PKG="${2:?package file}"
VERSION="${3:?expected version}"
WINDOW_TIMEOUT="${KAI_SMOKE_WINDOW_TIMEOUT:-90}"
STAY_UP_SECONDS="${KAI_SMOKE_STAY_UP:-10}"
# Package manager runs (network) and quick commands that must not hang.
PM_TIMEOUT="${KAI_SMOKE_PM_TIMEOUT:-600}"
CMD_TIMEOUT="${KAI_SMOKE_CMD_TIMEOUT:-60}"
CURRENT_STEP="start"

step() {
  CURRENT_STEP="$*"
  printf '\n==> %s\n' "$*"
}

# A GitHub workflow command's data: %, CR and LF escaped, at most ~40 lines.
annotation_text() { printf '%s' "$1" | head -n 40 | sed -e 's/%/%25/g' -e 's/\r/%0D/g' | awk 'NR > 1 { printf "%%0A" } { printf "%s", $0 }'; }

fail() {
  printf '\nSMOKE TEST FAILED (%s, %s): %s\n' "$FORMAT" "$(basename "$PKG")" "$*" >&2
  local detail=""
  if [ -s "${APP_LOG:-/nonexistent}" ]; then
    printf -- '--- app output (last 80 lines) ---\n' >&2
    tail -n 80 "$APP_LOG" >&2
    detail="$(printf '\n--- app output (last 15 lines) ---\n%s' "$(tail -n 15 "$APP_LOG")")"
  fi
  printf '::error title=Smoke test failed (%s)::%s\n' "$FORMAT $(basename "$PKG")" \
    "$(annotation_text "step \"$CURRENT_STEP\": $*$detail")"
  exit 1
}

# bounded <seconds> <command...>: runs it with a time limit; a hang fails the current step.
bounded() {
  local limit="$1" status=0
  shift
  timeout -k 10 "$limit" "$@" || status=$?
  if [ "$status" -eq 124 ] || [ "$status" -eq 137 ]; then
    fail "'$1' did not finish within ${limit}s (hung)"
  fi
  return "$status"
}

[ -f "$PKG" ] || fail "package file not found: $PKG"
case "$PKG" in /*) ;; *) PKG="$(pwd)/$PKG" ;; esac

if command -v apt-get >/dev/null 2>&1; then PM=apt; elif command -v dnf >/dev/null 2>&1; then PM=dnf; else
  fail "no apt-get or dnf in this image"
fi

step "Test tools (virtual display, window lookup)"
if [ "$PM" = apt ]; then
  export DEBIAN_FRONTEND=noninteractive
  bounded "$PM_TIMEOUT" apt-get -o Acquire::Retries=5 update -qq || fail "apt-get update failed"
  bounded "$PM_TIMEOUT" apt-get -o Acquire::Retries=5 install -y -qq xvfb xdotool procps file >/dev/null \
    || fail "could not install the test tools"
else
  bounded "$PM_TIMEOUT" dnf -y -q install xorg-x11-server-Xvfb xdotool procps-ng file findutils >/dev/null \
    || fail "could not install the test tools"
fi

# What the package installs, so step 5 can check every one of them is gone again.
case "$FORMAT" in
  deb)
    [ "$PM" = apt ] || fail ".deb needs an apt-based image"
    step "Install $(basename "$PKG") with apt (resolves its declared dependencies)"
    bounded "$PM_TIMEOUT" apt-get -o Acquire::Retries=5 install -y "$PKG" || fail "apt-get could not install the package"
    NAME="$(dpkg-deb -f "$PKG" Package)"
    FILES="$(dpkg -L "$NAME")"
    BIN=/usr/bin/kai
    ;;
  rpm)
    [ "$PM" = dnf ] || fail ".rpm needs a dnf-based image"
    step "Declared dependencies of $(basename "$PKG")"
    rpm -qp --requires "$PKG"
    step "Install $(basename "$PKG") with dnf (resolves its declared dependencies)"
    bounded "$PM_TIMEOUT" dnf -y install "$PKG" || fail "dnf could not install the package"
    NAME="$(rpm -qp --queryformat '%{NAME}' "$PKG")"
    FILES="$(rpm -ql "$NAME")"
    BIN=/usr/bin/kai
    ;;
  appimage)
    step "Unpack $(basename "$PKG") (containers have no FUSE, so the AppImage runs extracted)"
    APPDIR="$(mktemp -d /opt/kai-smoke.XXXXXX)"
    cp "$PKG" "$APPDIR/kai.AppImage"
    chmod +x "$APPDIR/kai.AppImage"
    (cd "$APPDIR" && ./kai.AppImage --appimage-extract >/dev/null) || fail "the AppImage could not be extracted"
    # An AppImage deliberately does not bundle the libraries every desktop has (the AppImage
    # "excludelist": fontconfig, HarfBuzz, FriBidi, EGL/GL, X11). A bare container is not a
    # desktop, so install exactly that baseline; anything else missing still fails below.
    step "Desktop baseline libraries an AppImage relies on (not bundled by design)"
    if [ "$PM" = apt ]; then
      bounded "$PM_TIMEOUT" apt-get -o Acquire::Retries=5 install -y -qq libfontconfig1 libharfbuzz0b libfribidi0 libegl1 libgl1 libx11-6 >/dev/null \
        || fail "could not install the desktop baseline"
    else
      bounded "$PM_TIMEOUT" dnf -y -q install fontconfig harfbuzz fribidi libglvnd-egl libglvnd-glx libX11 >/dev/null \
        || fail "could not install the desktop baseline"
    fi
    FILES="$(find "$APPDIR" -type f)"
    BIN="$APPDIR/squashfs-root/AppRun"
    ;;
  *) fail "unknown format $FORMAT" ;;
esac

step "Installed files"
[ -x "$BIN" ] || fail "$BIN is missing or not executable"
REAL_BIN="$(printf '%s\n' "$FILES" | grep -E '/bin/kai$' | head -n 1)"
[ -n "$REAL_BIN" ] && [ -x "$REAL_BIN" ] || fail "the package holds no executable bin/kai"
echo "desktop binary: $REAL_BIN"
file "$REAL_BIN"
NODE_BIN="$(printf '%s\n' "$FILES" | grep -E '/resources/node/(bin/)?node$' | head -n 1 || true)"
[ -n "$NODE_BIN" ] || fail "the bundled Node.js runtime is missing"
bounded "$CMD_TIMEOUT" "$NODE_BIN" --version || fail "the bundled Node.js does not run"
printf '%s\n' "$FILES" | grep -qE '/dist/cli/index\.js$' || fail "the bundled kai CLI (dist/cli/index.js) is missing"
if [ "$FORMAT" != appimage ]; then
  printf '%s\n' "$FILES" | grep -qE '^/usr/share/applications/.*\.desktop$' || fail "no desktop entry installed"
fi

step "Shared libraries"
# Also catches a binary built against a newer glibc than the image has: ldd then reports
# "version `GLIBC_2.xx' not found".
missing="$(timeout -k 10 "$CMD_TIMEOUT" ldd "$REAL_BIN" 2>&1 | grep 'not found' || true)"
if [ -n "$missing" ]; then
  echo "$missing"
  fail "shared libraries (or library versions) the binary needs are not installed (the package does not declare them):
$missing"
fi
echo "every shared library resolves"

step "kai --version"
# The AppImage's AppRun runs its desktop entry's command line (`kai open`) with the arguments
# appended, so `AppImage --version` opens the window instead; ask the binary inside it. The
# launch below still goes through AppRun, the way users start it.
VERSION_BIN="$BIN"
[ "$FORMAT" = appimage ] && VERSION_BIN="$REAL_BIN"
set +e
out="$(HOME="$(mktemp -d)" timeout -k 10 "$CMD_TIMEOUT" "$VERSION_BIN" --version 2>&1)"
version_status=$?
set -e
[ "$version_status" -eq 124 ] || [ "$version_status" -eq 137 ] \
  && fail "'kai --version' did not finish within ${CMD_TIMEOUT}s (hung)"
echo "$out"
echo "$out" | grep -qx "kai-desktop $VERSION" || fail "expected 'kai-desktop $VERSION'"

step "Launch the GUI on a virtual display"
export DISPLAY=:99
Xvfb :99 -screen 0 1920x1080x24 -nolisten tcp >/dev/null 2>&1 &
XVFB_PID=$!
for _ in $(seq 1 50); do xdotool getdisplaygeometry >/dev/null 2>&1 && break; sleep 0.2; done
xdotool getdisplaygeometry >/dev/null 2>&1 || fail "the virtual display did not start"
APP_HOME="$(mktemp -d)"
APP_LOG="$(mktemp)"
# A private home: nothing from the image, a clean first run. Software rendering: no GPU here.
HOME="$APP_HOME" XDG_CONFIG_HOME="$APP_HOME/.config" XDG_DATA_HOME="$APP_HOME/.local/share" \
  XDG_CACHE_HOME="$APP_HOME/.cache" LIBGL_ALWAYS_SOFTWARE=1 WEBKIT_DISABLE_DMABUF_RENDERER=1 \
  "$BIN" >"$APP_LOG" 2>&1 &
APP_PID=$!
if ! timeout "$WINDOW_TIMEOUT" sh -c 'until xdotool search --onlyvisible --name "Kai Terminal" >/dev/null 2>&1; do
  kill -0 '"$APP_PID"' 2>/dev/null || exit 3; sleep 1; done'; then
  kill -0 "$APP_PID" 2>/dev/null && fail "no 'Kai Terminal' window within ${WINDOW_TIMEOUT}s" \
    || fail "the app exited during start-up"
fi
echo "window mapped: $(xdotool search --onlyvisible --name 'Kai Terminal' | head -n 1)"
sleep "$STAY_UP_SECONDS"
kill -0 "$APP_PID" 2>/dev/null || fail "the app exited within ${STAY_UP_SECONDS}s of opening its window"
if grep -qiE 'panicked at|segmentation fault' "$APP_LOG"; then fail "the app reported a crash"; fi
echo "still running after ${STAY_UP_SECONDS}s"

step "Close the app"
kill "$APP_PID" 2>/dev/null || true
for _ in $(seq 1 50); do kill -0 "$APP_PID" 2>/dev/null || break; sleep 0.2; done
kill -9 "$APP_PID" 2>/dev/null || true
wait "$APP_PID" 2>/dev/null || true
kill "$XVFB_PID" 2>/dev/null || true

step "Uninstall"
case "$FORMAT" in
  deb) bounded "$PM_TIMEOUT" apt-get remove -y "$NAME" || fail "apt-get remove failed" ;;
  rpm) bounded "$PM_TIMEOUT" dnf -y remove "$NAME" || fail "dnf remove failed" ;;
  appimage) rm -rf "$APPDIR" ;;
esac
left=""
while IFS= read -r f; do
  [ -n "$f" ] || continue
  # Directories shared with other packages (/usr/bin, /usr/share/...) stay; files must go.
  if [ -f "$f" ] || [ -L "$f" ]; then left="$left$f"$'\n'; fi
done <<<"$FILES"
[ -z "$left" ] || { printf '%s' "$left"; fail "files were left behind after uninstalling"; }
running="$(pgrep -a -f "(/usr/bin/kai|/usr/lib/kai/|kai-smoke\.)" || true)"
[ -z "$running" ] || { echo "$running"; fail "Kai processes are still running after uninstalling"; }

printf '\nSMOKE TEST PASSED: %s (%s) installs, runs, opens its window and uninstalls cleanly.\n' \
  "$(basename "$PKG")" "$FORMAT"
