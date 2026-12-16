---
"@neon/config-runtime": minor
"neon": minor
---

Deploy Python functions. `neon deploy` packages each `runtime: "python314"` function in `neon.ts` and uploads it with that runtime. `neon functions deploy <slug>` stays the direct API call: it deploys one function from its flags alone and never reads `neon.ts`, so it does the same with or without one. `--runtime` defaults to `nodejs24`, as before; when that finds no Node entry file in a directory with a `pyproject.toml` or `main.py`, the error says to pass `--runtime python314`. With `--runtime python314` it packages `--src` (the uv project directory, by default the current one) with `--entrypoint` (the ASGI app as `module:attr`, by default `main:app`), an optional `--build` command and `--env`. The app is never searched for at deploy. A function's runtime can't change, so a deploy whose runtime differs from the one the function was first deployed with is refused before anything is uploaded.

Packaging copies the function's directory (what git ignores stays out), runs its `build` command in the copy, installs its `uv.lock` dependencies for Linux arm64 with the CLI's pinned uv (`NEON_UV` overrides it), checks that the entrypoint's module is in the bundle, writes `.neon/function.json`, compiles bytecode, checks compiled code against the runtime's libraries, and ZIPs the result with each file's Unix mode, so console scripts stay executable. A bundle may be up to 256 MiB compressed, 1 GiB uncompressed and 65,534 files (the platform takes 262,144, but the CLI's ZIP writer can't record more than 65,534); one over a limit is refused before upload, naming its largest packages. The developer's directory is never written to.

`@neon/config-runtime` exports `buildPythonFunctionBundle`, `pythonBundleOptionsFor` and `PYTHON_BUNDLE_LIMITS`, and `buildFunctionBundle` and `pushConfig` package `python314` functions rather than refusing them.
