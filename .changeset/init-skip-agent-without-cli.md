---
"neon": patch
---

`neon init` no longer installs Neon skills and MCP, or writes an API key, for a detected GitHub Copilot CLI or Grok Build whose `copilot` or `grok` command is not on PATH. It skips the agent with a warning, and interactive pickers list it unchecked; pass `--agent github-copilot-cli` or `--agent grok-build` to set it up anyway.
