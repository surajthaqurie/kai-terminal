---
"kai-terminal": patch
---

Code map: `index.json` is now compact and no longer stores the symbol lookup twice (it is rebuilt on load), so it is about 55-65% smaller and loads with about half the peak memory. A large map is parsed once per change instead of twice per MCP call. Existing maps keep working and are rewritten in the new format on their next refresh. The file cap is now at most 30,000 files (`KAI_MAX_INDEX_FILES`, was 50,000, which could exceed JavaScript's string limit and crash the save); a map over 256 MB fails with a clear message and the previous map is kept.
