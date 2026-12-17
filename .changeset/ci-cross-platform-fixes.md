---
"kai-terminal": patch
---

Fixes found by the first CI run of the reliability and release work on every platform.

- **Merging windows**: a tab's right-click menu now always lists the windows that are open at that moment. On Linux, **Merge all windows here** and **Move to ...** could be missing after a tab was moved to a new window, because the list was only read again when the window got focus.
- **Windows builds**: the bundled Node.js signature check gives the gpg that comes with Git for Windows the POSIX paths it expects, and a failed key import now shows everything gpg said.
- **macOS packaging**: an app whose `Info.plist` cannot be read is packaged under the bundle's own name; before, the error text was taken for the name of the executable.
