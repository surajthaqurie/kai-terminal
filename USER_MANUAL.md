# Kai Terminal User Manual

This manual covers every `kai` command: what it does, when to use it, and an example you can copy. If you are new to Kai, start with the [getting started guide](https://kai-terminal.vercel.app/guide), then come back here when you need a specific command.

**Where commands run.** Most commands work in any terminal (PowerShell, Command Prompt, Bash, Zsh) as well as inside Kai Terminal. These need a Kai Terminal tab: running an AI tool (`kai <agent>`), `kai stop`, `kai agent`, `kai graph`, `kai lsp` and `kai metrics`. Run one elsewhere and Kai tells you to open Kai Terminal with `kai open`.

**Help at any time.** `kai --help` lists every command, and `kai --version` prints the version you have.

| I want to… | Command |
| --- | --- |
| Open Kai on my project | `kai open` |
| Check that Kai is installed correctly | `kai health`, then `kai doctor` for detail |
| Run my AI coding tool | `kai claude .` (or another tool's name) |
| Go back to a plain terminal | `kai stop` |
| Connect every installed AI tool at once | `kai setup all` |
| See which AI tools Kai found | `kai list` |
| Connect Azure DevOps to this folder | `kai integration azure` |
| Chat in Microsoft Teams | `kai integration teams` once, then `kai teams` |
| Rebuild the map of my code | `kai graph update .` |
| Delete what Kai stored for a project | `kai remove -i .` and `kai remove -s .` |
| Quit Kai | `kai close` |

## Getting started

Open Kai, check your installation and quit Kai. These commands work in any terminal.

---

### kai open

- Opens Kai Terminal on a folder, or brings it to the front if it is already running. Without a path, it uses the folder you are in.
- Registers the folder as a project and turns on Code Mode for it, so `kai` commands in Kai know which project you are working on. Inside a git repository, the project is always the repository's top folder.
- Running `kai` with no arguments from an app launcher or desktop shortcut does the same.

```bash
kai open                        # open Kai on the current folder
kai open /path/to/project       # open Kai on another folder
```

---

### kai health

- A quick check that the Kai command line is installed and ready.

```bash
kai health
```

Output:

```text
✔ Kai v0.2.3 is ready

✔ Fast and private · Free
```

---

### kai doctor

- A detailed check of your setup: Kai's version, its data folder (`~/.kai`), your `PATH`, and whether the desktop app can be found. On Linux it also checks the app-menu entry.
- Include its output when you report a problem.

```bash
kai doctor
```

---

### kai close

- Quits every running Kai Terminal window, on Windows, macOS and Linux.

```bash
kai close
```

## AI coding tools

Run your AI coding tool with Kai, and connect or disconnect tools. Wherever this manual shows `<agent>`, use one of these names:

| Tool | Name |
| --- | --- |
| Claude Code | `claude` |
| Cursor | `cursor` |
| Codex | `codex` |
| Gemini CLI | `gemini` |
| GitHub Copilot / VS Code | `copilot` |
| Windsurf | `windsurf` |
| Cline | `cline` |
| OpenCode | `opencode` |
| Aider | `aider` |
| Antigravity | `agy` |

---

### kai <agent>

- Runs an AI coding tool on a project, for example `kai claude .` (the dot means "this folder").
- The first time, Kai connects the tool to its MCP server, which gives the tool a map of your code. It then turns on Code Mode, builds or refreshes the code map, and starts the tool.
- When the tool exits, Kai updates the map with what changed.
- Extra arguments are passed on to the tool. Any program on your `PATH` can be run this way.

```bash
kai <agent> .
```

---

### kai stop

- Turns Code Mode off and returns to a plain terminal. Your code maps and files are kept.

```bash
kai stop
```

---

### kai setup

- Connects Kai to one AI tool, or to every installed tool with `all`. Works in any terminal.
- Only Kai's own entry is added to the tool's settings. Nothing else in them changes.
- The same command is available as `kai agent add <agent>` inside Kai Terminal, and as `kai mcp <agent>`.

```bash
kai setup all                   # connect every installed tool
kai setup <agent>               # connect one tool, e.g. kai setup claude
```

Options: `--print` (show the settings without writing them), `--dry-run` (show what would change), `--force` (replace an existing Kai entry), `--project` (use the project's settings file instead of your user settings), `--global` (use your user settings).

---

### kai agent remove

- Disconnects an AI tool from Kai. Your code is never touched.
- `kai remove -m <agent>` does the same and works in any terminal.

```bash
kai agent remove <agent>        # e.g. kai agent remove claude
kai remove -m <agent>           # same, from any terminal
```

Add `--dry-run` to see what would change first.

---

### kai list

- Shows the AI tools installed on this computer and whether each one is connected to Kai.
- Other views: `-m` the MCP server and its tools, `-i` your indexed projects, `-s` stored sessions, `-c` Kai's configuration.

```bash
kai list                        # AI tools (same as kai list -a)
kai list -m                     # MCP server status and tools
kai list -i                     # indexed projects
```

## Integrations

Integrations let your AI tools, or you, work with an outside service. They are off until you set them up, and they work in any terminal as well as in Kai.

- **Azure DevOps** belongs to a folder: your AI tools can read that project's work items, pull requests and builds.
- **Microsoft Teams** belongs to you: you read and send messages in a terminal tab. AI tools cannot use it.

Sign-ins are stored in your operating system's secure storage (Windows DPAPI, macOS Keychain, Linux Secret Service), never in a repository or an AI tool's settings.

---

### kai integration list

- Shows every integration and its state for the current folder: not set up, signed in but not used here, active here, or needing a new sign-in.

```bash
kai integration list            # add --json for scripts
```

---

### kai integration azure

- Sets up Azure DevOps for the current folder in one step. It is safe to run again: it checks what is already done and only asks about what is missing.
- **Sign-in:** reuses a working sign-in, or signs you in through your browser, the Azure CLI or a personal access token (PAT).
- **Project:** the organization, project and repository come from the folder's git remote (`dev.azure.com`, `*.visualstudio.com` and Azure DevOps Server addresses, HTTPS or SSH). With no Azure remote, you pick from a list. For an Azure DevOps Server SSH remote, Kai finds the server's web address and asks you to confirm it before signing in.
- **AI tools:** connects Kai to every installed AI tool that is not connected yet, after asking once. Nothing else in their settings changes.
- **Check:** makes a small real request for work items, pull requests and builds, so a token that cannot read is caught right away, with a hint about the missing permission.
- **Access is read-only** unless you turn on write tools (below). Work item searches always stay inside the active project.

```bash
kai integration azure                               # run inside the project folder
kai integration azure --yes                         # no questions (for scripts)
kai integration azure --org contoso --pat-stdin     # pipe a token in, never as an argument
kai integration azure --project Payments --repo api # when the folder has no Azure remote
kai integration azure --no-agents                   # do not change any AI tool's settings
```

Other options: `--az` (sign in with the Azure CLI) and `--server-url <url>` (Azure DevOps Server; pipe a token with `--pat-stdin`, because on-premises servers do not accept Azure CLI tokens).

A running AI tool is told when its tool list changes, so most pick up the new tools on their own. Restart one that does not.

---

### Azure DevOps folder settings

These change a folder that is already connected. They do not sign in again, and they run on their own rather than together with the setup options above.

```bash
kai integration azure --merge-branch main                          # where new branches start and pull requests go
kai integration azure --branch-pattern "^feature/[0-9]+-[a-z-]+$"  # pattern new branch names should match
kai integration azure --clear-merge-branch --clear-branch-pattern  # back to the defaults
kai integration azure --allow-writes                               # let AI tools make changes (asks first)
kai integration azure --no-writes                                  # read-only again (the default)
```

- **Merge branch and branch pattern** are guidance for AI tools, which read them through the `kai_workflow_rules` tool. Kai never checks a branch name or blocks a commit or push. A branch the repository does not have is refused, and a broken pattern is explained and not saved. Quote the pattern; in Command Prompt use double quotes so `^` is kept.
- **Write tools** let AI tools comment on, create and update work items, change their state, and open and comment on pull requests. They never create branches, merge or delete. Only you can turn them on: the command asks first (`--yes` answers for you) and refuses to run inside an AI tool's session. A personal access token needs **Work Items (Read & write)** and **Code (Read & write)**. See [MCP.md](MCP.md) for the full tool list.

---

### Azure DevOps in the desktop app

Everything above is also in **AI Providers (robot icon) → Integrations**. It uses the same sign-ins and folder connections as the commands.

- **Connect Azure DevOps** opens a Microsoft sign-in page in your browser and continues by itself when you finish. You can also sign in with the Azure CLI (run `az login` first) or a personal access token. **Open the token page in your browser** takes you to the right Azure DevOps page: choose **New Token** and give it read access to Work Items, Code and Build.
- **Several accounts:** each folder has one active account, marked **Active**. Use **Make active** to switch and **Add account** to sign in with another Microsoft account. Accounts are grouped by person.
- **More** on the card holds the **Merge branch** and **Branch naming (regex)** settings described above. **Remove** clears each one.
- The cards refresh on their own when you open the tab or return to the window, so changes made in a terminal show up right away.
- **Azure DevOps Server** (on-premises) is set up from a terminal: `kai integration azure --server-url <url> --pat-stdin`. The account then appears in the list.
- If a build of Kai has no browser sign-in set up, **Connect Azure DevOps** is turned off and says so; use `kai integration azure --az` or `--pat-stdin` instead. Maintainers: see `docs/azure-devops-sign-in.md`.

---

### kai azure list

- Shows each signed-in account with its projects. The folder's active project is marked `*`.

```bash
kai azure list                  # --repos shows every project's repositories, --json for scripts
```

---

### kai azure active

- Switches this folder's active project. Other folders are not affected.

```bash
kai azure active --name Payments    # add --repo <name|none> or --org <name> if needed
kai azure active                    # pick a project from a list
```

---

### kai azure remove

- `kai azure remove` disconnects this folder. Your sign-in and every other folder stay as they are.
- `kai remove --name <id>` removes an account everywhere: it signs out, deletes the stored token and disconnects every folder that used it. `<id>` is the account id from `kai integration list` (for example `azure-devops:contoso`) or the organization name. It shows what it will remove and asks first.

```bash
kai azure remove                    # this folder only
kai remove --name contoso           # the whole account (add --yes to skip the question)
```

---

### kai integration teams

- Signs you in to Microsoft Teams in your browser, once. Teams is your own account, shared by every terminal and not tied to a folder.
- Checks that your teams and chats can be read. Reading channel messages needs an administrator's approval in most organizations; if it is missing, Kai signs in without it and says so. Chats and sending to channels work without it.
- In the desktop app, the **Microsoft Teams** card in **Integrations** offers **Connect**, **Test connection**, **Switch account** and **Sign out**.

```bash
kai integration teams               # sign in and check access
kai integration teams --channels    # add channel messages after an administrator approved them
kai integration teams remove        # sign out and delete the token
```

---

### kai teams

- Opens Microsoft Teams chat in the current tab: teams, channels and chats on the left, the conversation on the right, and a message box at the bottom. Everything works with the mouse or the keyboard, in Kai or in any other terminal.
- **Keys:** `Enter` sends, `Ctrl+J` adds a new line, `Up` and `Down` switch conversation while the box is empty, `PageUp` and `PageDown` scroll, `Esc` clears and then leaves. `Ctrl+C` also leaves.
- **Images and files:** pictures show inline in terminals that can draw them (Kai Terminal, iTerm2, WezTerm, mintty). To send one, copy it and press `Ctrl+V`, or click **Attach**. Up to 4 items per message; files up to 2 GB are shared through your OneDrive as a link.
- **Stays current:** the open conversation refreshes every few seconds and the chat list every 20 seconds. **●** marks chats with unread messages. Scroll to the top to load older messages.
- **Only for you:** AI tools cannot read or send Teams messages. No MCP tool exists for it, and both Teams commands refuse to run inside an AI tool's session.

```bash
kai teams                           # first time: run kai integration teams
```

## Shared Agent

Use the Claude Code or OpenCode installed on another PC, or let your other PCs use yours. Shared Agent is in the desktop app: **AI Providers (robot icon) → Shared Agent**. The people on two connected PCs can also send each other messages.

A dot on the AI Providers icon shows what this PC is doing: **blue** while it shares its agents, **green** while it is connected to another PC's agent, and blinking between the two when both are true.

> Shared Agent is encrypted end to end, but use it only on networks you trust, and never port-forward its port.

### Share my agent

- **Start sharing** in **Share my agent**, or with the switch in the header. The port is 8765 unless you choose another (1024 to 65535). Sharing is always off when Kai starts.
- **Agents:** choose which agents to share. Claude Code and OpenCode can be shared; other coding tools Kai finds are listed with the reason they cannot be shared yet.
- **Invite:** choose how long the link lives (5, 15 or 60 minutes, or until you stop sharing) and click **Generate link**. A link works once. Send it to the other PC yourself.
- **Connected PCs:** for each PC that joined, set which agents and models it may use, a daily token limit, a requests-per-hour limit, and whether it may use your agent from its terminal. You can also see its usage, read and send messages, rename it, disconnect it or remove it. Up to 50 PCs can join.
- **Access requests:** a PC can ask for more, such as another agent or model. Runs are billed to your account, so only you decide: **Allow** or **Deny**.
- **Network:** shows this PC's addresses and safety code. On Windows, **Allow on my network** adds a firewall rule for the port, limited to your local network. To let a PC outside your network join, point an HTTPS tunnel at the port and paste its address; Kai never opens a tunnel for you.

### Use a shared agent

- **Join:** paste the invite link. The PC appears under **Joined PCs** with whether it is online and which agents it shares.
- **Chat:** pick the agent, type and press `Enter` (`Shift+Enter` for a new line). Answers appear as they are written. **Pop out** opens the chat in its own window; **New chat** starts over.
- **One PC at a time:** joining or connecting to another PC disconnects the current one. A disconnected PC stays in the list, and **Connect** switches back without a new invite.
- If the other PC is offline, busy or has removed you, the chat says so. Nothing runs on your own PC.

### Use in terminal

Select a joined PC and turn on **Use in terminal** (the other PC's owner must allow it). While it is on, `kai claude` and `kai opencode` in any Kai tab chat with that PC's agent.

- `/attach <file>` sends a text file with your next message, `/new` starts a new conversation, and `/exit` or `Ctrl+D` leaves.
- `/request model <name>` or `/request agent <claude|opencode>` asks the owner for more, and `/requests` shows the answers. `/model` shows the model in use.
- `kai claude -p "…"` asks one question and prints the answer.

### What a shared agent can do

- **It only chats.** It runs read-only in an empty folder and cannot read or change your files, run commands or use MCP tools. No setting changes this.
- **Encrypted end to end.** Everything between the two PCs is encrypted and signed by Kai, so the network and any tunnel in between only see encrypted data. Shared Agent works only between Kai Terminal PCs.
- **Safety code.** Both PCs show a code such as `K7QF-2M9D-XR4T`. If the codes match, you are connected to the right PC with no one in between.
- **Your network only,** unless you set up a tunnel address yourself.

## Code map

Kai keeps a map of your code (files, functions, classes and imports) so AI tools can find what they need. `kai <agent>` builds and updates it for you; these commands let you manage it yourself.

---

### kai graph

- **What it is:** an index of the symbols in your code and how files import each other. It is built by a fast text scan, not a full compiler.
- **Where it lives:** `~/.kai/projects/<project-id>/`, outside your repository. Your code is never changed.
- **One map per repository:** any folder inside a git repository uses the map of the repository's top folder.
- Building a map also installs a small `commit-msg` git hook that removes AI "Co-authored-by" lines from commit messages. It keeps any hook you already had.

```bash
kai graph init .                # build the map from scratch
kai graph update .              # rebuild and refresh the map
kai graph status .              # map size, symbol counts and freshness
kai graph prune                 # remove maps of deleted folders
kai remove -i .                 # delete this project's map (--dry-run previews first)
```

## Sessions and data

Everything Kai stores lives in `~/.kai/`, never in your repository.

---

### kai remove

- Deletes what Kai stored. Add `--dry-run` to any of these to see what would be removed first.

```bash
kai remove -s .                 # this project's session and cache files
kai remove -s all               # session and cache files of every project
kai remove -i .                 # this project's code map
kai remove -m <agent>           # disconnect an AI tool from Kai
kai remove --name <account-id>  # remove an integration account everywhere
```

Use `kai list -s` to see stored session files and `kai list -i` to see indexed projects.

## Diagnostics

Check language servers and Kai's own performance. These run inside Kai Terminal.

---

### kai lsp

- Checks which language servers are installed (`typescript-language-server`, `rust-analyzer`, `pyright`, `gopls`) and prints the install command for any that are missing.

```bash
kai lsp
```

---

### kai metrics

- Shows local timing statistics, operation counts and token estimates. Nothing is sent anywhere.

```bash
kai metrics                     # show statistics
kai metrics clear               # delete them
```
