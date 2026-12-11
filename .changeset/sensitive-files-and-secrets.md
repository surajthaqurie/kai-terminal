---
"kai-terminal": patch
---

Kai's code map no longer lets links, alternative paths or symbol signatures expose files and secrets it is meant to keep out.

- **Links**: a link inside a project is judged by where it leads as well as by its name. A folder link to `.git`, `node_modules`, a hidden or `.gitignore`d folder, or a file link to `.env` or `.git/config`, is not indexed and cannot be read through the MCP tools.
- **Secrets in signatures**: symbol signatures and import paths stored in the index and returned by `kai_find_symbol` and `kai_plan_task` no longer contain secret values. Passwords and keys assigned to names like `DB_PASSWORD` or `apiKey`, known token formats, private keys and passwords in connection URLs are replaced with `<redacted>`. Existing indexes are rebuilt on their next refresh.
- **One policy**: indexing, the freshness check, every MCP read path, Code Mode path hints and project rule files now share one list of credential files and folders (more of them: `.git-credentials`, `.pgpass`, `*.tfstate`, `*.tfvars`, `kubeconfig`, `.envrc`, key stores, and anything inside `.git`, `.ssh`, `.aws`, ...) and one secret detector, so a file one part refuses cannot be served by another.
