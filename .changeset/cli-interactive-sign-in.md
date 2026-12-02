---
"neon": patch
---

A coding agent's shell that has a terminal, such as the `!` shell of OpenCode, Kilo, Gemini CLI, Qwen Code, or Copilot CLI, now signs you in again in the browser when the stored session has expired, instead of exiting 1 with `Not signed in: profile "DEFAULT" holds a session that has expired`. Shells with no terminal still exit 1 with the `neon login` and API key options, and CI with the `NEON_API_KEY` option.
