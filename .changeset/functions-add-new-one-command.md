---
"neon": major
---

**Breaking:** `neon functions add` and `neon functions new` are now one command with two names. The argument is a template ID, or else the slug of a function of your own, and `--template <id>` installs a template under another slug: `neon functions add hello --template basic`.

What changes for `neon functions add`:

- A slug that is also a template ID (`basic`, `python`, `mastra`, `sentry`, ...) installs that template. Pass `--source functions/<slug>.ts` for a function of your own.
- A slug that is nearly a template ID fails: one letter off (`sentri`), two letters swapped, or the ID without its hyphens (`exportcsv`). `--source` works here too.
- It needs a connection to the Function Registry, unless `--source` or another flag describes your own code.
- When it creates `neon.ts`, it no longer installs `@neon/config` and `@neon/env` without asking. A terminal asks, and `--install` or `--yes` installs.

What changes for `neon functions new`:

- A name that no template has, such as `hello`, adds a function of your own instead of failing. A name that is nearly a template ID, or that can't be a slug, still fails.
- `--config` needs a file that exists.

Both exit with 1 when an install fails. The files stay, and the output has the command to retry.
