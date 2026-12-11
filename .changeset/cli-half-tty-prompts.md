---
"neon": patch
---

Require both stdin and stdout to be interactive terminals (and non-structured output where `-o json`/`-o yaml` applies) before opening interactive prompts across `projects`, `claim`, `profile`, `bootstrap`, `checkout`, `config`, and `git`. Non-interactive refusals exit non-zero (including `neon git cleanup --prune-neon-branches`) with `No interactive terminal.` errors.
