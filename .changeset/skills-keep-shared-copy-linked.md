---
"neon": patch
---

`neon skills`, `neon init`, and `neon bootstrap` now update a skill's shared copy in `.agents/skills` when installing for one agent, and keep that agent's link to it. Before, they replaced the link with a standalone copy in the agent's own folder (such as `.claude/skills`) and left the shared copy outdated.
