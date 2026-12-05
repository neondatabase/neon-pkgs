---
"neon": minor
---

`neon ask "<question>"` takes the question as a positional, and `neon docs` and `neon docs search` accept `--query "<terms>"`. `neon ask --prompt` and `neon docs "<terms>"` keep working; passing the positional and the flag together is an error.
