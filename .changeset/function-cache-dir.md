---
"@neon/config-runtime": minor
---

`plan`, `apply`, `pushConfig` and `createBranch` accept `functionCacheDir`, a directory that records each upload, so an unchanged function returns `action: "noop"` and isn't uploaded again. `plan` accepts `bundleFunction`, which can now return a file map as well as a ZIP, and `createBranch` accepts `apiHost`.
