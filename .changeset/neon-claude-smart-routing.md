---
"neon": minor
---

Add `neon claude --smart-routing` (POC), which routes Claude Code's general-purpose subagents through the Neon AI Gateway router: each subagent runs on the model `routes:select` picks for its task. `--router-name` picks the router (default `stable`). When the gateway can't route, the launch warns and goes ahead without it.
