---
"neon": patch
---

`neon init -y` now fails at the link step and says why when your stored credential can't be read, such as a locked OS keyring item or a damaged `credentials.json` or `profiles.json`, as other commands do. Before, it treated you as signed out: it skipped the link and exited 0, or, from a coding agent, reported a failed browser sign-in. Without `--mcp-auth`, init's MCP step still configures OAuth in that case.
