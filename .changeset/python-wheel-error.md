---
"@neon/config-runtime": patch
"neon": patch
---

The Neon CLI now links to the Python wheel guide when uv fails to install dependencies. When the CLI detects an incompatible wheel, it also shows how to add a prebuilt manylinux arm64 wheel with uv.
