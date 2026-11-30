---
"kai-terminal": minor
---

Shared Agent: use a joined PC's agent from the terminal, and the Connected PCs fixes.

- **Fixed "Invalid id."** under a connected PC's **Usage**, and **Remove**, **Disconnect**, **Agent settings → Save** and **Cancel invite** silently doing nothing in the desktop app. The desktop shell numbers every request with an `id` field, which overwrote the PC's or invite's `id`; those requests now use `deviceId` / `inviteId`.
- **Windows Firewall check**: while sharing, the Share screen says whether Windows Firewall lets other PCs reach the port. If not (the usual reason the same-network address works on this PC but not from any other), **Allow on my network** adds one inbound rule for that port, limited to the local subnet, after Windows asks for permission.
- **Connected PCs**: the address, last seen and request count wrap instead of being cut off; every PC can be removed (connected ones too, with a confirm), **Clear disconnected** removes all disconnected PCs at once, and an open Usage or Agent settings panel closes with its PC.
- **Use in terminal**: each joined PC in **Use a shared agent** has a switch. Switch it on for one PC and, until you switch it off, `kai claude` and `kai opencode` in any Kai Terminal tab chat with that PC's agent: no PC name to type. Answers stream in, `/attach <file>` sends a file with the next message, `/new` starts over, Ctrl+C stops an answer, and `-p "…"` asks once and prints the answer. Tokens count toward that PC in the panel. Leaving the PC switches it off. Refused inside an AI agent's session, like Shared Agent itself.
