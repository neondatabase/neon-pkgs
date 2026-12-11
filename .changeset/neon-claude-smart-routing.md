---
"neon": minor
---

Add `neon claude --smart-routing`, a preview that needs the account to be enabled for it (its flags are hidden from `--help`), which routes Claude Code's general-purpose subagents through the Neon AI Gateway router: each subagent runs on the model `routes:select` picks for its task. `--router-name` picks the router (default `stable`). When the gateway can't route, the launch warns and goes ahead without it. In a routed session, `/smart-router on|off|logs|usage` turns routing off and on, lists the routing decisions and shows estimated spend and savings, and a status line shows the routing state and savings unless you have your own status line.
