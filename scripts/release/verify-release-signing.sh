#!/usr/bin/env bash
# Independent check of the updater signatures, right before a release is published (CI2-03).
#
#   scripts/release/verify-release-signing.sh <artifacts dir> <signing dir> <public-key-hex file>
#
# Checks what installed apps will check, with OpenSSL instead of the app's own code:
#   1. SHA256SUMS.sig is a 64-byte Ed25519 signature over SHA256SUMS that verifies against the
#      public key COMPILED INTO THE APP (src-tauri/update-public-key.hex), not merely against
#      whatever key signed it;
#   2. every installer that will be uploaded is listed exactly once, under its bare file name,
#      and hashes to the listed value (nothing modified after signing, nothing unsigned);
#   3. nothing is listed that will not be uploaded, and every listed name carries the release
#      version the app reads from it (kai_<version>_... / kai-<version>-...rpm).
# Exits non-zero, naming the problem, on any failure; publication stops there.
set -euo pipefail

ARTIFACTS="${1:?artifacts directory}"
SIGNING="${2:?signing directory}"
PUBLIC_KEY_FILE="${3:?public key hex file}"
VERSION="${KAI_RELEASE_VERSION:-}"

fail() { echo "::error::release signature check: $*" >&2; exit 1; }

SUMS="$SIGNING/SHA256SUMS"
SIG="$SIGNING/SHA256SUMS.sig"
[ -s "$SUMS" ] || fail "SHA256SUMS is missing or empty: the in-app updater could not verify this release"
[ -f "$SIG" ] || fail "SHA256SUMS.sig is missing"
[ "$(wc -c <"$SIG" | tr -d ' ')" -eq 64 ] || fail "SHA256SUMS.sig is not a 64-byte Ed25519 signature"

hex="$(tr -d '[:space:]' <"$PUBLIC_KEY_FILE" | tr 'A-F' 'a-f')"
[[ "$hex" =~ ^[0-9a-f]{64}$ ]] || fail "$PUBLIC_KEY_FILE does not hold a 32-byte hex key"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
# SubjectPublicKeyInfo for Ed25519 = fixed 12-byte prefix + the 32 raw key bytes.
printf '%b' "$(printf '302a300506032b6570032100%s' "$hex" | sed 's/../\\x&/g')" >"$work/pub.der"
openssl pkey -pubin -inform DER -in "$work/pub.der" -out "$work/pub.pem" 2>/dev/null ||
  fail "the compiled-in public key is not a valid Ed25519 key"
openssl pkeyutl -verify -pubin -inkey "$work/pub.pem" -rawin -in "$SUMS" -sigfile "$SIG" >/dev/null 2>&1 ||
  fail "SHA256SUMS.sig does not verify against the public key compiled into the app ($hex): installed apps would refuse this release"
echo "signature verifies against the compiled-in key $hex"

# Listed names, in order; each exactly once.
cut -c67- "$SUMS" | sed 's/^\*//' >"$work/listed"
dupes="$(sort "$work/listed" | uniq -d)"
[ -z "$dupes" ] || fail "listed more than once: $dupes"
find "$ARTIFACTS" -type f \( -name '*.deb' -o -name '*.AppImage' -o -name '*.appimage' -o -name '*.rpm' \
  -o -name '*.exe' -o -name '*.msi' -o -name '*.dmg' \) >"$work/files"
[ -s "$work/files" ] || fail "no installers under $ARTIFACTS"

problems=0
while IFS= read -r file; do
  name="$(basename "$file")"
  expected="$(awk -v n="$name" '{ f = substr($0, 67); sub(/^\*/, "", f); if (f == n) print $1 }' "$SUMS")"
  if [ -z "$expected" ]; then
    echo "NOT SIGNED: $name is uploaded but not listed in SHA256SUMS" >&2
    problems=$((problems + 1))
    continue
  fi
  actual="$(sha256sum "$file" | cut -d ' ' -f 1)"
  if [ "$actual" != "$expected" ]; then
    echo "MODIFIED: $name hashes to $actual, SHA256SUMS lists $expected" >&2
    problems=$((problems + 1))
  else
    echo "ok  $name"
  fi
done <"$work/files"
while IFS= read -r name; do
  grep -qF "/$name" "$work/files" || { echo "EXTRA: $name is listed but not uploaded" >&2; problems=$((problems + 1)); }
  if [ -n "$VERSION" ]; then
    case "$name" in
      "kai_${VERSION}_"* | "kai-${VERSION}-"*.rpm) ;;
      *) echo "VERSION: $name does not carry version $VERSION" >&2; problems=$((problems + 1)) ;;
    esac
  fi
done <"$work/listed"
[ "$problems" -eq 0 ] || fail "$problems problem(s) between SHA256SUMS and the files to publish"
echo "every installer is listed once and matches its signed checksum"
