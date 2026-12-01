---
"neon": patch
---

`neon init` no longer fails at the skills step on Node.js older than 22.20 when it picks the agent setup itself, as `neon init -y` does. It skips skills, finishes the plugin, MCP, link, and `neon.ts` steps, and lists the `neon skills` command to run after you upgrade Node.js. `--skill` and MCP flags still fail on an older Node.js.
