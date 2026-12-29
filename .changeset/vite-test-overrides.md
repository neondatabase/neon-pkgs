---
"@neon/vite": patch
---

Vitest stops when tests load `.env.local` and the shell overrides one of the linked branch's variables, such as `DATABASE_URL`, with the same error as `vite`. The tests used to write to and delete from both databases.
