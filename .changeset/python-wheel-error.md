---
"@neon/config-runtime": patch
"neon": patch
---

When a Python function deploy rejects a wheel, the error now explains the manylinux arm64 requirement and shows how to add a prebuilt wheel with uv.
