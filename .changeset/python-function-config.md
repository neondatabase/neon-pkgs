---
"@neon/config": minor
"@neon/config-runtime": minor
"neon": minor
---

Declare Python functions in `neon.ts`. A function definition takes a static `runtime` (`"nodejs24"` or `"python314"`; without one a function is Node, as before). A Python function names its ASGI app in `entrypoint`, as `module:attr` such as `"mysite.asgi:application"`. Without one it runs `"main:app"`, the `app` in `main.py` (exported as `DEFAULT_PYTHON_ENTRYPOINT`), the way a Node function's directory runs its `index.ts`. It can also set `build`, a shell command run before deploying. `FunctionDef` is now `NodeFunctionDef | PythonFunctionDef`, so the types and `defineConfig`'s validation agree on what goes together: a `python314` function can't set `bundler` or `externalPackages`, and `entrypoint` and `build` need `runtime: "python314"`. A function's runtime is fixed: the `branch` closure can restate it but not change it, and can't make a function Python. A resolved `python314` function always carries its `entrypoint` (`"main:app"` when left out), and `build` when set.

`neon dev` can't run Python functions locally yet: it leaves `python314` functions out with a warning and serves the rest, rather than serving them as Node functions.
