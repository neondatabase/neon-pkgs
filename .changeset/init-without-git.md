---
"neon": patch
---

Without Git, `neon init` now says which plugin and skills retries need Git and prints a `neon mcp --oauth` command that sets up the Neon MCP server for the plugin's agents without it. `neon skills` and `neon skills update` print one sentence naming Git instead of the skills CLI's clone error.
