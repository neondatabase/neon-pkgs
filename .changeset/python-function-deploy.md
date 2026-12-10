---
"@neon/config-runtime": minor
"neon": minor
---

Deploy Python functions. `neon deploy` packages each `runtime: "python314"` function in `neon.ts` and uploads it with that runtime, and `neon functions deploy <slug>` deploys one, from `--src`, `--entrypoint` (the ASGI app as `module:attr`) and `--build`, each defaulting to the function's declaration in `neon.ts`. `--runtime` defaults to the runtime `neon.ts` declares too, so a Python function is never deployed as Node by leaving it out (a function's runtime can't change afterwards), and `neon functions deploy <slug>` with no flags deploys a function `neon.ts` declares as Python. Without a declaration it is `nodejs24`. When `neon.ts` can't be read it is `nodejs24` too, with a warning naming `--runtime`, unless the directory has a `pyproject.toml`: then the deploy stops and asks for `--runtime`. The app is never searched for at deploy: without an entrypoint from either, the deploy stops and names `--entrypoint`.

Packaging copies the function's directory (what git ignores stays out), runs its `build` command in the copy, installs its `uv.lock` dependencies for Linux arm64 with the CLI's pinned uv (`NEON_UV` overrides it), checks that the entrypoint's module is in the bundle, writes `.neon/function.json`, compiles bytecode, checks compiled code against the runtime's libraries, and ZIPs the result with each file's Unix mode, so console scripts stay executable. A bundle may be up to 256 MiB compressed, 1 GiB uncompressed and 65,534 files (the platform takes 262,144, but the CLI's ZIP writer can't record more than 65,534); one over a limit is refused before upload, naming its largest packages. The developer's directory is never written to.

`@neon/config-runtime` exports `buildPythonFunctionBundle`, `pythonBundleOptionsFor` and `PYTHON_BUNDLE_LIMITS`, and `buildFunctionBundle` and `pushConfig` package `python314` functions rather than refusing them.
