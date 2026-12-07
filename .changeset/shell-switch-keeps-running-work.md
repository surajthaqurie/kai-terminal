---
"kai-terminal": patch
---

Changing a terminal's shell from the footer no longer stops anything. It used to restart the terminal after a confirmation, which ended whatever was running in it (a build, a dev server, ssh, an agent).

- **Idle terminal**: it switches to the new shell right away, with no question. It keeps its pane and folder, the output already on screen stays above a dim `── <shell> ──` line, and the next command runs in the new shell.
- **Command still running**: that terminal is left alone. The chosen shell opens in a new pane beside it, in the same folder, and takes the focus. If the tab has no room for another pane, it opens in a new tab. A short notice says what happened.
