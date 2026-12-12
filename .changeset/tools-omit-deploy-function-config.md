---
"@neon/tools": major
---

`functions.deploy` omits `config` from its input and output schemas until Functions config variables reach GA, and describes `environment` as all environment variables. Projects with config variables enabled can still pass `config` through `@neon/sdk`'s `neon.functions.deploy`.
