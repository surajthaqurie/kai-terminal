---
"kai-terminal": patch
---

Running work, updates and window safety.

- **Commands running inside a Windows shell are protected.** Closing a tab, pane or window, loading a workspace, switching a terminal's shell, installing an update or quitting now asks first while a PowerShell cmdlet or script (`Start-Sleep`, `.\build.ps1`), a cmd built-in (`for`, `copy`) or any command in a WSL shell is running. Before, these looked idle and were ended without a question. Kai learns this from an invisible prompt marker its shells now draw; a Windows shell without one (an uninstrumented shell, or a profile that replaces the prompt) is treated as busy, so closing it asks.
- **No terminal slips past the question.** A pane still reconnecting after a reload or a tab move is included in every check. Closing the last window checks every terminal the app runs, including any the window does not show. A shell that finishes starting just after its window closed is ended instead of running unseen. A reload while a tab's shell is starting no longer adds a "Recovered" tab. If more than 8 MB of output had to be skipped while a tab was moving, the terminal says so. Replies to terminal queries from a program started right after an agent finishes are no longer dropped.
- **Moving a tab:** a tab of eight panes with very colourful scrollback no longer fails to move to a new window.
- **Updates:** when Kai itself is signed, an update must carry the same Windows publisher or the same macOS team, and pass Gatekeeper on macOS, before it is installed. Fedora, RHEL and openSUSE get the `.rpm`. A stable install is never offered a pre-release, and `-rc` versions sort before the release.
- **Music player and windows:** the YouTube player is sandboxed and can no longer navigate Kai's window. Its own links (logo, title, "Watch on YouTube") do nothing; use "Open in browser". Kai's windows load only Kai's own page.
- **Shared Agent:** another device on the network that knows a PC's id can no longer end that PC's chat sessions or fill the host's session table. Each run's working folder is private, emptied before the run and removed after it.
