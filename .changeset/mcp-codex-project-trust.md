---
"neon": patch
---

`neon mcp --project --agent codex` (and `neon init` / `neon bootstrap` with project-level MCP for Codex) now warns when Codex does not trust the project yet. Codex skips a project's `.codex/config.toml` until you trust the folder, so the Neon server stayed missing even though the CLI reported it as installed.
