#!/usr/bin/env bash
# Builds the macOS release disk image from the .app Tauri produced, signing and
# notarizing on the way (CI2-01).
#
#   scripts/release/macos-package.sh <path/to/kai.app> <output dir> <version> <arch label: aarch64|x64>
#
# Writes <output dir>/kai_<version>_<arch>.dmg. The .app is changed in place (signed, stapled).
#
# Why this order. Every step seals what the next one consumes, so nothing may change a
# file after it has been signed or notarized:
#   1. temporary keychain (random password, unlocked, certificate imported, codesign allowed
#      to use the key without a prompt, put on the search list) and the identity is checked;
#   2. nested code is signed inside-out (deepest first): the bundled Node.js with its JIT
#      entitlements (src-tauri/macos/node.entitlements), any other Mach-O without;
#   3. the .app is signed last: its main executable and the seal over everything above;
#      hardened runtime and a secure timestamp everywhere (both required for notarization);
#   4. the signed app is verified (strict, deep), with hardened runtime and the team ID;
#   5. the app is notarized (zip of the bundle, wait for the result, refuse anything but
#      "Accepted" and print Apple's log) and the ticket is stapled into the bundle, so the
#      app is also trusted offline once it has been copied out of the disk image;
#   6. the disk image is built FROM the stapled app (before, the old workflow signed the app
#      after the DMG had been made, so the DMG shipped the unsigned app), then signed,
#      notarized and stapled itself (the outermost container users download);
#   7. final validation of the artifact that ships: Gatekeeper accepts the DMG, and the app
#      inside the mounted DMG verifies, is stapled and is accepted as Notarized Developer ID.
#
# Signing is required when KAI_REQUIRE_SIGNING is 1/true (release.yml sets it for every
# tag build). Then any missing credential fails here, naming the missing secret, never its
# value. When no Apple credential is set at all and signing is not required (a development
# build), or KAI_ALLOW_UNSIGNED_INSTALLERS is 1/true (release.yml, until a certificate exists),
# the DMG is built unsigned and the script says so. A half-configured set always fails.
#
# Credentials (GitHub Actions secrets in the `release` environment): APPLE_CERTIFICATE (base64
# .p12, Developer ID Application), APPLE_CERTIFICATE_PASSWORD, APPLE_SIGNING_IDENTITY,
# APPLE_TEAM_ID, and for notarization ONE of:
#   - an App Store Connect API key (preferred): APPLE_API_KEY (the AuthKey_<id>.p8 file's
#     contents), APPLE_API_KEY_ID, APPLE_API_ISSUER. The key is written to a 0600 file, handed
#     to `notarytool store-credentials --key <file>` and deleted at once: no secret is ever on
#     a command line;
#   - an Apple ID: APPLE_ID and APPLE_PASSWORD (an app-specific password). notarytool takes that
#     password only as an argument (`--password`), so for the second or so that
#     `store-credentials` runs it is visible in the process list of the (single-use) runner.
# Never echoed; never written anywhere but 0600 files deleted right after use, and the temporary
# keychain (which then holds the notary credentials) deleted on exit.
set -euo pipefail

APP="${1:?path to the .app bundle}"
OUT="${2:?output directory}"
VERSION="${3:?version}"
ARCH="${4:?arch label (aarch64 or x64)}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NODE_ENTITLEMENTS="${KAI_NODE_ENTITLEMENTS:-$HERE/../../src-tauri/macos/node.entitlements}"
NOTARY_TIMEOUT="${KAI_NOTARY_TIMEOUT:-2h}"

fail() { echo "::error::macOS packaging: $*" >&2; exit 1; }
step() { printf '\n==> %s\n' "$*"; }

case "${KAI_REQUIRE_SIGNING:-}" in 1 | true | TRUE | yes) REQUIRE=1 ;; *) REQUIRE=0 ;; esac
# A release tag always publishes production artifacts: signing cannot be switched off there.
case "${GITHUB_REF:-}" in refs/tags/v*) REQUIRE=1 ;; esac
# ...except that a release may be unsigned while no Apple credential exists at all.
case "${KAI_ALLOW_UNSIGNED_INSTALLERS:-}" in 1 | true | TRUE | yes) ALLOW_UNSIGNED=1 ;; *) ALLOW_UNSIGNED=0 ;; esac
[ -d "$APP" ] || fail "no .app bundle at $APP"
case "$ARCH" in aarch64 | x64) ;; *) fail "arch label must be aarch64 or x64, not '$ARCH'" ;; esac

SIGNING_VARS=(APPLE_CERTIFICATE APPLE_CERTIFICATE_PASSWORD APPLE_SIGNING_IDENTITY APPLE_TEAM_ID)
API_KEY_VARS=(APPLE_API_KEY APPLE_API_KEY_ID APPLE_API_ISSUER)
APPLE_ID_VARS=(APPLE_ID APPLE_PASSWORD)
any_set() { local v; for v in "$@"; do [ -n "${!v:-}" ] && return 0; done; return 1; }
if any_set "${API_KEY_VARS[@]}" && any_set "${APPLE_ID_VARS[@]}"; then
  fail "notarization credentials for both an API key (APPLE_API_KEY...) and an Apple ID (APPLE_ID, APPLE_PASSWORD) are set; keep one (the API key is preferred; see RELEASE_GUIDE.md, section 1.2)."
elif any_set "${API_KEY_VARS[@]}"; then
  NOTARY_MODE=api-key
  NOTARY_VARS=("${API_KEY_VARS[@]}")
elif any_set "${APPLE_ID_VARS[@]}"; then
  NOTARY_MODE=apple-id
  NOTARY_VARS=("${APPLE_ID_VARS[@]}")
else
  NOTARY_MODE=none
  NOTARY_VARS=()
fi
missing=()
present=0
for v in "${SIGNING_VARS[@]}" ${NOTARY_VARS[@]+"${NOTARY_VARS[@]}"}; do
  if [ -n "${!v:-}" ]; then present=$((present + 1)); else missing+=("$v"); fi
done
if [ "$NOTARY_MODE" = none ]; then
  missing+=("and either APPLE_API_KEY APPLE_API_KEY_ID APPLE_API_ISSUER (preferred) or APPLE_ID APPLE_PASSWORD")
fi
if [ "$present" -eq 0 ] && [ "$REQUIRE" -eq 0 ]; then
  SIGN=0
  echo "::warning::macOS packaging: no Apple signing credentials and signing is not required: building an UNSIGNED, un-notarized disk image (development build; Gatekeeper will block it on other Macs)."
elif [ "$present" -eq 0 ] && [ "$ALLOW_UNSIGNED" -eq 1 ]; then
  SIGN=0
  echo "::warning::macOS packaging: no Apple signing credentials: building an UNSIGNED, un-notarized disk image for this release (KAI_ALLOW_UNSIGNED_INSTALLERS). Gatekeeper blocks it until the user clears the quarantine flag."
elif [ "${#missing[@]}" -gt 0 ]; then
  if [ "$REQUIRE" -eq 1 ]; then
    fail "signing and notarization are required for this build, but these secrets are not set: ${missing[*]} (see RELEASE_GUIDE.md, section 1.2)."
  fi
  fail "Apple signing credentials are only partly configured (missing: ${missing[*]}); set all of them or none (see RELEASE_GUIDE.md, section 1.2)."
else
  SIGN=1
fi

WORK="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/kai-macos-package.XXXXXX")"
KC="$WORK/kai-signing.keychain-db"
ORIGINAL_KEYCHAINS=()
cleanup() {
  if [ "${SIGN:-0}" -eq 1 ]; then
    if [ "${#ORIGINAL_KEYCHAINS[@]}" -gt 0 ]; then
      security list-keychains -d user -s "${ORIGINAL_KEYCHAINS[@]}" >/dev/null 2>&1 || true
    fi
    security delete-keychain "$KC" >/dev/null 2>&1 || true
  fi
  rm -rf "$WORK"
}
trap cleanup EXIT

# Mach-O: thin 32/64-bit in either byte order, or a universal ("fat") binary. 0xcafebabe is
# also a Java class file's magic; a fat header's architecture count is small, a class
# file's version field is not.
is_macho() {
  local magic
  magic="$(head -c 8 "$1" 2>/dev/null | od -An -tx1 | tr -d ' \n')"
  case "${magic:0:8}" in
    cffaedfe | cefaedfe | feedfacf | feedface) return 0 ;;
    cafebabe | bebafeca) [ "${#magic}" -ge 16 ] && [ "$((16#${magic:8:8}))" -lt 64 ] && return 0 ;;
  esac
  return 1
}

notary_field() { printf '%s' "$1" | tr -d '\n' | sed -n "s/.*\"$2\"[[:space:]]*:[[:space:]]*\"\([^\"]*\)\".*/\1/p"; }

notarize() {
  local file="$1" label="$2" out id status
  echo "submitting $label to Apple's notary service (waiting up to $NOTARY_TIMEOUT)..."
  out="$(xcrun notarytool submit "$file" --keychain-profile kai-notary --keychain "$KC" \
    --wait --timeout "$NOTARY_TIMEOUT" --output-format json)" || true
  id="$(notary_field "$out" id)"
  status="$(notary_field "$out" status)"
  echo "notarization of $label: id=${id:-none} status=${status:-unknown}"
  if [ "$status" != "Accepted" ]; then
    if [ -n "$id" ]; then
      echo "--- notary log for $id ---"
      xcrun notarytool log "$id" --keychain-profile kai-notary --keychain "$KC" || true
    else
      printf '%s\n' "$out"
    fi
    fail "notarization of $label ended '${status:-without a result}'"
  fi
}

# PlistBuddy prints its errors on stdout, so its output counts only when it succeeds.
MAIN_EXE_NAME="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$APP/Contents/Info.plist" 2>/dev/null)" ||
  MAIN_EXE_NAME="$(basename "$APP" .app)"
MAIN_EXE="$APP/Contents/MacOS/$MAIN_EXE_NAME"
[ -f "$MAIN_EXE" ] || fail "the app's main executable is missing: $MAIN_EXE"
NODE_BIN="$APP/Contents/Resources/resources/node/node"
[ -f "$NODE_BIN" ] || fail "the bundled Node.js is missing: $NODE_BIN"

if [ "$SIGN" -eq 1 ]; then
  step "1. Temporary keychain and signing identity"
  KC_PASSWORD="$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  security create-keychain -p "$KC_PASSWORD" "$KC"
  security set-keychain-settings -lut 21600 "$KC"
  security unlock-keychain -p "$KC_PASSWORD" "$KC"
  (
    umask 077
    printf '%s' "$APPLE_CERTIFICATE" | base64 --decode >"$WORK/certificate.p12"
  ) || fail "APPLE_CERTIFICATE is not valid base64"
  security import "$WORK/certificate.p12" -k "$KC" -P "$APPLE_CERTIFICATE_PASSWORD" -f pkcs12 \
    -T /usr/bin/codesign -T /usr/bin/security >/dev/null ||
    fail "the certificate could not be imported (wrong APPLE_CERTIFICATE_PASSWORD, or not a .p12)"
  rm -f "$WORK/certificate.p12"
  security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$KC_PASSWORD" "$KC" >/dev/null
  while IFS= read -r kc; do
    kc="${kc#"${kc%%[![:space:]]*}"}"
    kc="${kc%\"}"
    kc="${kc#\"}"
    [ -n "$kc" ] && ORIGINAL_KEYCHAINS+=("$kc")
  done < <(security list-keychains -d user)
  security list-keychains -d user -s "$KC" ${ORIGINAL_KEYCHAINS[@]+"${ORIGINAL_KEYCHAINS[@]}"}
  # Read all the output before searching it: `grep -q` on a pipe exits at the first match, and with
  # pipefail the writer's broken pipe would then fail the check.
  identities="$(security find-identity -v -p codesigning "$KC")" || fail "the signing identities in the temporary keychain could not be listed"
  grep -qF "$APPLE_SIGNING_IDENTITY" <<<"$identities" ||
    fail "APPLE_SIGNING_IDENTITY does not name a valid code-signing identity in APPLE_CERTIFICATE"
  echo "signing identity found in the temporary keychain"
  if [ "$NOTARY_MODE" = api-key ]; then
    (
      umask 077
      printf '%s\n' "$APPLE_API_KEY" >"$WORK/notary-key.p8"
    )
    xcrun notarytool store-credentials kai-notary --key "$WORK/notary-key.p8" --key-id "$APPLE_API_KEY_ID" \
      --issuer "$APPLE_API_ISSUER" --keychain "$KC" >/dev/null || {
      rm -f "$WORK/notary-key.p8"
      fail "the notary service refused APPLE_API_KEY / APPLE_API_KEY_ID / APPLE_API_ISSUER"
    }
    rm -f "$WORK/notary-key.p8"
    echo "notarization: App Store Connect API key $APPLE_API_KEY_ID"
  else
    # notarytool has no other way to take an Apple ID password (RELEASE_GUIDE.md 1.2).
    xcrun notarytool store-credentials kai-notary --apple-id "$APPLE_ID" --team-id "$APPLE_TEAM_ID" \
      --password "$APPLE_PASSWORD" --keychain "$KC" >/dev/null ||
      fail "the notary service refused APPLE_ID / APPLE_PASSWORD / APPLE_TEAM_ID"
    echo "notarization: Apple ID (app-specific password)"
  fi

  SIGN_ARGS=(--force --timestamp --options runtime --keychain "$KC" --sign "$APPLE_SIGNING_IDENTITY")

  step "2. Sign nested code, deepest first"
  nested=()
  while IFS= read -r -d '' f; do
    [ "$f" = "$MAIN_EXE" ] && continue
    is_macho "$f" && nested+=("$f")
  done < <(find "$APP/Contents" -type f -print0)
  # Deepest paths first, so a container is never signed before what it contains.
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    if [ "$f" = "$NODE_BIN" ]; then
      codesign "${SIGN_ARGS[@]}" --entitlements "$NODE_ENTITLEMENTS" "$f"
      echo "signed (JIT entitlements): ${f#"$APP/"}"
    else
      codesign "${SIGN_ARGS[@]}" "$f"
      echo "signed: ${f#"$APP/"}"
    fi
  done < <(for f in ${nested[@]+"${nested[@]}"}; do printf '%s\t%s\n' "$(printf '%s' "$f" | tr -cd '/' | wc -c)" "$f"; done | sort -rn | cut -f2-)

  step "3. Sign the app bundle"
  codesign "${SIGN_ARGS[@]}" "$APP"

  step "4. Verify the signed app"
  codesign --verify --deep --strict --verbose=2 "$APP"
  details="$(codesign -dv --verbose=4 "$APP" 2>&1)"
  printf '%s\n' "$details" | grep -E '^(Identifier|TeamIdentifier|Authority|Timestamp|CodeDirectory)' || true
  printf '%s\n' "$details" | grep -qE 'flags=0x[0-9a-f]*\(runtime\)|flags=.*runtime' || fail "the app was signed without the hardened runtime"
  printf '%s\n' "$details" | grep -qx "TeamIdentifier=$APPLE_TEAM_ID" || fail "the app's team identifier is not APPLE_TEAM_ID"
  entitlements="$(codesign -d --entitlements - "$NODE_BIN" 2>/dev/null)" || fail "the entitlements of the bundled Node.js could not be read"
  grep -q 'com.apple.security.cs.allow-jit' <<<"$entitlements" ||
    fail "the bundled Node.js lacks its JIT entitlement (it would crash under the hardened runtime)"

  step "5. Notarize and staple the app"
  ditto -c -k --keepParent "$APP" "$WORK/app-for-notary.zip"
  notarize "$WORK/app-for-notary.zip" "the app"
  xcrun stapler staple "$APP"
  xcrun stapler validate "$APP"
fi

step "6. Build the disk image from the $([ "$SIGN" -eq 1 ] && echo 'signed, stapled' || echo 'UNSIGNED') app"
mkdir -p "$OUT"
DMG="$OUT/kai_${VERSION}_${ARCH}.dmg"
STAGE="$WORK/dmg-root"
mkdir -p "$STAGE"
ditto "$APP" "$STAGE/$(basename "$APP")"
ln -s /Applications "$STAGE/Applications"
rm -f "$DMG"
# GitHub's macOS runners sometimes report "Resource busy" from hdiutil; a retry clears it.
made=0
for attempt in 1 2 3; do
  if hdiutil create -volname "kai" -srcfolder "$STAGE" -ov -format UDZO -imagekey zlib-level=9 "$DMG" >/dev/null; then
    made=1
    break
  fi
  echo "hdiutil create failed (attempt $attempt of 3); retrying in 10 s"
  rm -f "$DMG"
  sleep 10
done
[ "$made" -eq 1 ] || fail "hdiutil could not create the disk image"

if [ "$SIGN" -eq 1 ]; then
  codesign --force --timestamp --keychain "$KC" --sign "$APPLE_SIGNING_IDENTITY" "$DMG"
  codesign --verify --strict --verbose=2 "$DMG"
  notarize "$DMG" "the disk image"
  xcrun stapler staple "$DMG"
  xcrun stapler validate "$DMG"
fi

step "7. Validate the artifact that ships"
MOUNT="$WORK/mnt"
mkdir -p "$MOUNT"
hdiutil attach -nobrowse -readonly -noautoopen -mountpoint "$MOUNT" "$DMG" >/dev/null || fail "the disk image does not mount"
SHIPPED_APP="$MOUNT/$(basename "$APP")"
status=0
if [ ! -x "$SHIPPED_APP/Contents/MacOS/$MAIN_EXE_NAME" ]; then
  echo "the disk image does not hold the app" >&2
  status=1
elif [ "$SIGN" -eq 1 ]; then
  codesign --verify --deep --strict --verbose=2 "$SHIPPED_APP" || status=1
  xcrun stapler validate "$SHIPPED_APP" || status=1
  spctl --assess --type execute --verbose=4 "$SHIPPED_APP" 2>&1 | tee "$WORK/spctl-app.txt" || status=1
  grep -q 'source=Notarized Developer ID' "$WORK/spctl-app.txt" || status=1
fi
hdiutil detach "$MOUNT" -quiet || hdiutil detach "$MOUNT" -force -quiet || true
[ "$status" -eq 0 ] || fail "the app inside the disk image failed validation"
if [ "$SIGN" -eq 1 ]; then
  spctl --assess --type open --context context:primary-signature --verbose=4 "$DMG" 2>&1 | tee "$WORK/spctl-dmg.txt" ||
    fail "Gatekeeper rejects the disk image"
  grep -q 'source=Notarized Developer ID' "$WORK/spctl-dmg.txt" || fail "the disk image is not accepted as Notarized Developer ID"
  echo "SIGNED AND NOTARIZED: $DMG"
else
  echo "UNSIGNED: $DMG"
fi
shasum -a 256 "$DMG"
