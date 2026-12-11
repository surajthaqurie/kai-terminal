---
"kai-terminal": patch
---

Kai no longer ends running commands without asking when you switch a terminal's shell, install an update or quit.

- **One rule everywhere**: a terminal at its prompt is safe to end; a terminal running a command, or one Kai cannot check, is asked about first. Nothing running means no question. Cancel leaves everything as it was, and if a command starts while the question is open you are asked again.
- **Updates**: when installing would end running commands (in any window), Kai asks first. Cancel keeps the downloaded, verified update ready, and "Install now" installs it later without downloading again. A double click starts one install.
- **Quitting**: on macOS, Cmd+Q and the app menu's Quit now ask first, like closing the last window. If the window cannot answer, Kai no longer closes it on a timer while commands run; pressing close again closes it.
- **Shell switching**: a terminal Kai cannot check is now treated like a busy one: it is left alone and the new shell opens beside it.
