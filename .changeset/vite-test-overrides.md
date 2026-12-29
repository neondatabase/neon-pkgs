---
"@neon/vite": patch
---

Vitest stops when tests load `.env.local` and the shell overrides some of the linked branch's variables, such as `DATABASE_URL`, as `vite` does. The tests used to write to and delete from both databases. The error names the variables, and says how to test on another database.
