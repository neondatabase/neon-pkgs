---
"@neon/config": minor
---

`NeonFunctionSnapshot` now carries `runtime`: the runtime family the function's deployments use (for example `nodejs24`), as the Functions API reports it for the active deployment, or for the most recent one when nothing is active yet. It is absent before a function's first deployment. A function's runtime never changes, so this is what a new deployment has to match.
