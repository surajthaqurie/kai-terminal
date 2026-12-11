---
"kai-terminal": patch
---

Reloading a window keeps its terminals, the project index follows `.gitignore` files exactly like git, and each window may do only what it needs.

- **Reload keeps your terminals**: if a window's page reloads (the webview recovering from a crash, or F5 in a development build), its shells keep running and the window comes back with the same tabs, attached to them: the screen, then what was printed meanwhile, then live output. Nothing is started twice. A shell the window cannot place goes into a "Recovered" tab instead of disappearing. In the released app F5 and Ctrl+R no longer reload the window by accident.
- **`.gitignore` like git**: nested `.gitignore` and `.ignore` files, `!` re-includes, `**`, character classes and escapes now behave as in git, using the widely used `ignore` library. A broken or pathological pattern is skipped instead of slowing down or breaking indexing, and each ignore file is read once per scan.
- **Tighter window permissions**: the music mini player and the popped-out Shared Agent chat can no longer send app events to other windows or reach window and system features they do not use, and the chat window can only chat (it cannot change sharing, invites or the firewall). The backend checks which window is asking. Every command's allowed windows are now listed in one reviewed table that the tests enforce.
