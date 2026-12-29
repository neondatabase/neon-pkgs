---
"@neon/vite": minor
---

`call` refuses a field that the endpoint doesn't take, which the API used to drop without an error. It is a type error, and in development `call` throws and names the field when only the value has it. Code that passes a whole row to an endpoint that takes some of its fields has to pick them, such as `const { id, name } = row`. Requests of a build don't change.
