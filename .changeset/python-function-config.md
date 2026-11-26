---
"@neon/config": minor
"@neon/config-runtime": minor
"neon": minor
---

Declare Python functions in `neon.ts`. A function definition takes a static `runtime` (`"nodejs24"` or `"python314"`; without one a function is Node, as before). A Python function names its ASGI app in `entrypoint`, as `module:attr` such as `"main:app"` or `"mysite.asgi:application"`, and can set `build`, a shell command run before deploying. `FunctionDef` is now `NodeFunctionDef | PythonFunctionDef`, so the types and `defineConfig`'s validation agree on what goes together: a `python314` function must set `entrypoint` and can't set `bundler` or `externalPackages`, and `entrypoint` and `build` need `runtime: "python314"`. A function's runtime is fixed: the `branch` closure can restate it but not change it, and can't make a function Python. Resolved functions carry `entrypoint` and `build` when set.

This version can't deploy or run Python functions yet. `neon deploy` (and `pushConfig`, before it changes anything) and `neon dev` refuse a `python314` function with "Python functions aren't supported in this version yet", as does `buildFunctionBundle`, instead of treating it as a Node function.
