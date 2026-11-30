---
"kai-terminal": patch
---

MCP: agent sessions share one index refresh. Every agent session runs its own `kai mcp` server; when the code map went stale they each rebuilt it in turn. Now a session that finds another one rebuilding waits for it (without freezing its own requests) and reuses the result, and requests inside one session no longer rebuild side by side.
