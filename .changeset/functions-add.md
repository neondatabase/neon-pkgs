---
"neon": minor
"@neon/config-runtime": minor
---

Add a function from an existing project with `neon functions add <slug> --source <dir>`, the same command as `neon config add function`, which now takes a source directory as well as a handler file. A directory with an `index.ts`, `index.js` or `index.mjs` is declared as a Node function. A directory with a `pyproject.toml` is a Python function: the CLI reads the project once, without running it, finds its ASGI app and the framework that creates it (FastAPI, Starlette, Litestar, Quart, Django, Flask), and asks you to confirm the runtime, the framework, the `entrypoint` and a `build` command (Django proposes `python manage.py collectstatic --noinput`). What you confirm is written to `neon.ts` as `runtime: "python314"`, `entrypoint` and `build`. `--runtime`, `--entrypoint`, `--framework` and `--build`/`--no-build` answer the questions, and `-y` takes what was found. A Flask app is told how to wrap it with a2wsgi, a project without `uv.lock` is reminded to run `uv lock`, and creating `neon.ts` for a Python function installs no npm packages. Like `config add`, `neon functions add` needs no Neon account and makes no API calls; to read a Python project, the first run on a machine downloads uv and Python 3.14. It refuses to declare a Python function when the project's own `@neon/config` predates Python functions, since `neon.ts` would then stop loading.

`@neon/config-runtime` exports what the CLI uses for this: `detectSourceRuntime`, `inspectPythonProject` and `ensureCliPython`.
