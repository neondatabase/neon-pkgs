---
"neon": patch
---

`neon functions new` now warns when it shortens the function slug it derives from a template ID longer than 20 characters (for example, `handle-form-submissions` becomes `handleformsubmission`), and suggests `--slug` to choose another one.
