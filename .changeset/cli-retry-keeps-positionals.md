---
"neon": patch
---

A command that the CLI retries after refreshing an expired sign-in or completing an SSO step-up now runs with its original arguments. Before, the retry of a subcommand with a required argument, such as `neon branches delete <id|name>`, failed with "Not enough non-option arguments".
