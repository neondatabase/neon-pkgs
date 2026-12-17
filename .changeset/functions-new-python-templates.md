---
"neon": minor
"@neon/config-runtime": minor
---

`neon functions new` scaffolds Python templates. A template whose `template.json` sets `"runtime": "python314"`, an `"entrypoint"` and the `"files"` of its uv project is copied into `functions/<slug>/` as it is and declared in `neon.ts` with `runtime: "python314"` and that entrypoint, which is left out when it is `main:app`, the default. Its install step runs `uv lock` with the CLI's own uv (the prompt, `--yes` and `--no-install` work as they do for npm dependencies), and creating `neon.ts` for it installs no npm packages. The CLI accepts these `template.json` fields before the published template schema lists them. `@neon/config-runtime` exports `ensureCliUv` and `PINNED_UV_VERSION`.
