---
"kai-terminal": minor
---

Set Up Dependencies: on a clean computer Kai now says what is missing and installs it for you. A few seconds after the first launch, if Git or Node.js and npm are missing, a setup window lists each tool with its status and an **Install** button. It is also in the command palette ("Set Up Dependencies") and in Diagnostics ("Check dependencies"). The AI coding CLIs (Claude Code, Codex, Gemini CLI, opencode, GitHub Copilot CLI) are listed as optional.

- **Every OS**: winget, then Scoop, then Chocolatey on Windows; Homebrew on macOS (Apple's Command Line Tools for Git when Homebrew is missing); apt, dnf, yum, pacman, zypper or apk on Linux; the host's package manager inside the Flatpak. Without a package manager, each tool links to its official download page.
- **One click for everything missing**: when more than one tool is missing, **Install missing tools** installs them all from one terminal tab (one package-manager call, so one `sudo` prompt on Linux). Tools already installed are skipped, and only Kai's dependencies are installed: no editors or other apps, and the AI CLIs stay optional.
- **Installs run where you can see them**: Install opens a new terminal tab and types the command, so `sudo` passwords, Windows permission prompts and package-manager questions reach you. On Windows the tab uses PowerShell, not WSL or Git Bash.
- **Checks that match reality**: macOS's built-in `git` stub only counts when the Command Line Tools are installed. Node.js older than 18, or Node.js without npm, is reported. Kai's own bundled Node.js never counts. `npm install -g` uses `sudo` only when the global folder belongs to root, and Windows uses `npm.cmd`, which a fresh Windows' PowerShell execution policy cannot block.
- **No restart needed**: **Re-check** picks up the PATH a fresh install saved (from the Windows registry, or from the login shell plus Homebrew's folder on macOS/Linux), so new tabs and the Git features find the tool right away. Closing the window keeps it from appearing at launch again until something else goes missing.
