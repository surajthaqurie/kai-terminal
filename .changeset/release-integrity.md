---
"kai-terminal": patch
---

Releases are now signed, notarized and installer-tested before they are published, and in-app updates are checked more strictly.

- **Signed releases are required**: a release tag no longer publishes unless the Windows installers are Authenticode-signed, the macOS app and disk image are signed with a Developer ID, notarized by Apple and stapled, and the update checksums are signed. A missing or wrong credential stops the release in its first minute, naming the secret (never its value).
- **macOS packaging fixed**: the app is now signed and notarized before the disk image is made from it. Earlier releases signed the app after the disk image had been built, so the downloaded app was not signed.
- **Every installer is tried before publishing**: each Windows (NSIS, MSI, ARM64), macOS (Apple Silicon, Intel) and Linux (`.deb`, `.rpm` on Fedora, AppImage; x86_64 and ARM64) installer is installed on a clean machine, launched until its window shows, and uninstalled. Any failure stops the release.
- **Releases are final**: a published release is never re-uploaded; the release is assembled as a draft and made public only after its files are checked.
- **Updates**: the version is now read from the signed installer name, so an old signed installer offered under a newer release tag is refused. The background installer checks the file's hash again right before installing it (and on Windows keeps it locked until the install ends), and records the outcome in `update-helper.log`.
