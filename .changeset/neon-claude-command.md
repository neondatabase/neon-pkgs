---
"neon": minor
---

Add `neon claude`, which launches Claude Code with every model request going to the branch's Neon AI Gateway. Each launch mints a short-lived `ai_gateway:invoke` credential, passes it to Claude Code only through its environment, and revokes it on exit. Arguments after `--` go to Claude Code, and a `--settings` among them is merged into the launch's settings. It refuses to launch when Claude Code's managed settings set a credential, base URL, model or provider key (`--allow-managed-settings` overrides that), checks that the account can serve the launch's models, and is not supported on Windows yet.
