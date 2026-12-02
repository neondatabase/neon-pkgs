---
"neon": patch
---

A command run from a terminal now signs you in again in the browser when the stored session has expired, also when a coding agent's environment marker is set, as in the `!` shell of OpenCode, Kilo, Gemini CLI, Qwen Code, or Copilot CLI. This matches what those terminals already got with no stored credential. CI and shells with no terminal still exit 1 with the `neon login` and API key options.
