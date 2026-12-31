# @neon/vite

## 0.3.0

### Minor Changes

- 05a79c4: Support TanStack Start apps. The Function `web` serves the files of the build and renders the pages, and `call` works in a loader on the server. Pages render without the session of the visitor, an error or a page with a failed component is never cached, and server functions and server routes of Start are refused. Use an endpoint of `api` instead. On another host, `neon({ anonymousPages: true })` does the same.

## 0.2.0

### Minor Changes

- 51b60d5: `NEON_ENV_SOURCE=process` makes the plugin use only the environment and ignore `.env`, `.env.local` and `.neon`, for example to run an app in a CI job with the variables of another branch. When the dev server or the build needs a variable that the environment lacks, it stops instead of using a file.
- 602de77: `neon({ setupCommand: "npm run setup" })` names the command that prepares a branch, and the errors about missing variables say to run it instead of `neon env pull`. `resolveAppOrigin` says where to set `APP_ORIGIN` when it is missing.
- 9ea6427: `call` refuses a field that the endpoint doesn't take, which the API used to drop without an error. After the upgrade, TypeScript reports an error where your code passes such a field, for example a whole row to an endpoint that takes only some of its columns. To fix it, pass only the fields the endpoint takes, such as `const { id, name } = row`, or add the field to the endpoint's schema. When only the value has the extra field, `call` throws in development and names it. Requests of a build don't change.

### Patch Changes

- ade391e: The Function `web` answers a page of the app, such as `/projects/1`, to clients that accept anything, such as curl and link previews, and `vite` answers 404 where the deployed app does: for a missing file, and for a route that ends like one, such as `/users/ana.smith`.
- 699cfe0: Vitest stops when tests load `.env.local` and the shell overrides some of the linked branch's variables, such as `DATABASE_URL`, as `vite` does. The tests used to write to and delete from both databases. The error names the variables, and says how to test on another database.
- Updated dependencies [d71ce81]
  - @neon/config@1.20.2
  - @neon/config-runtime@1.18.4

## 0.1.2

### Patch Changes

- @neon/config@1.20.1
- @neon/config-runtime@1.18.3

## 0.1.1

### Patch Changes

- Updated dependencies [f2ff6ec]
  - @neon/config-runtime@1.18.2

## 0.1.0

### Minor Changes

- d5b78a4: First public version. The Vite plugin serves the Neon Functions in `neon.ts` during development, and gives browser code their URLs and typed calls to an Effect `HttpApi`.
