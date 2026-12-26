---
"@neon/functions": patch
---

`attachDatabasePool` keeps the process running when a client loses its connection while it is checked out, for example during a transaction. The query still rejects, and the error goes to `onUnexpectedError` or `console.error` unless your code listens for `error` on that client.
