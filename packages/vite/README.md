# @neon/vite

Vite plugin for a frontend that calls [Neon Functions](https://neon.com/docs/compute/functions/overview). It serves the Functions in `neon.ts` during development, gives the browser their URLs, and types calls to an [Effect](https://effect.website) `HttpApi` without shipping Effect.

This package is not published yet.

> **Requirements:** Node.js >= 20.19 and Vite 6, 7 or 8. `call` also needs `effect` `^4.1.0`, an optional peer.

```ts
// vite.config.ts
import { neon } from "@neon/vite";
import { defineConfig } from "vite";

export default defineConfig({ plugins: [neon()] });
```

The plugin reads the closest `neon.ts`. Link a branch and pull its variables first, with `neon link` and `neon env pull`.

## Development

`vite` starts every Function in `neon.ts` in its own process, on its own localhost port:

```text
[neon] api is on http://localhost:8787
[neon] chat is on http://localhost:8788
```

- **Ports:** the first free one from 8787 up, or the Function's `dev.port`.
- **Variables:** what `.env` and `.env.local` set, the Function's `env` in `neon.ts`, and `APP_ORIGIN`, the origin that Vite serves. Use `APP_ORIGIN` as the allowed CORS origin.
- **Reload:** a Function restarts when its code changes. Requests that arrive in the meantime wait. A change to `neon.ts`, `.neon` or a dotenv file restarts Vite.
- **Hosts:** the Functions follow Vite's [`server.allowedHosts`](https://vite.dev/config/server-options#server-allowedhosts). Add the host of a tunnel there.
- **HTTPS:** with `server.https`, the Functions use the same certificate.

Startup stops, and names the variable, when one is missing, belongs to a branch other than the linked one, or is overridden by a different value in your shell.

A Function named `web` is the built frontend, so Vite takes its place. Python Functions are skipped with a warning.

## `functionUrl`

```ts
import { functionUrl } from "@neon/vite/client";

const reply = await fetch(`${functionUrl("chat")}/messages`, { method: "POST" });
```

| Where | `functionUrl("api")` |
| --- | --- |
| Development | `http://localhost:8787` |
| Build | The Function's URL on the linked branch |
| Build, default branch, Function with `customDomains` | `https://` and the first custom domain |

The build asks the `neon` CLI whether the linked branch is the default one, only when a custom domain depends on it.

## `call`

`call` sends a request to the Function with the slug `api` and returns its JSON. It needs the `HttpApi` definition, exported as `api` from `shared/api.ts`:

```ts
// shared/api.ts
export const api = HttpApi.make("app").add(
  HttpApiGroup.make("projects").add(
    HttpApiEndpoint.post("create", "/projects", {
      payload: Schema.Struct({ name: Schema.String, due: Schema.Date }),
      success: Schema.Struct({ id: Schema.String, due: Schema.Date }),
    }),
  ),
);
```

Register its type once, anywhere in the browser code:

```ts
import type { api } from "../shared/api";

declare module "@neon/vite/client" {
  interface Register {
    api: typeof api;
  }
}
```

```ts
import { call, CallError } from "@neon/vite/client";

const project = await call("projects.create", {
  payload: { name: "Website", due: "2027-01-31T00:00:00.000Z" },
});
project.due; // string
```

- The input holds the parts that the endpoint declares: `params`, `query`, `payload` and `headers`.
- Input and result have the types of the JSON. A date is a string, and a branded ID is a plain string.
- Cookies are sent. A third argument takes `headers` and `signal`.
- An error status throws a `CallError` with `endpoint`, `status` and `body`.
- An endpoint that streams or answers with bytes is left out. Use `fetch` with `functionUrl`.

For a definition in another file, set the path relative to `neon.ts`: `neon({ api: "contract/http.ts" })`.

## Build

`vite build` writes static files that any host can serve. The URLs of the linked branch are part of them, so the build needs the branch's variables, in CI too, and each branch needs its own build. When `neon.ts` declares a Function named `web`, it also writes that Function to its `source`:

```ts
// neon.ts
functions: {
  web: { name: "Web", source: "dist/web.mjs" },
  api: { name: "API", source: "functions/api.ts" },
}
```

`web` serves every file of the build, including images, fonts and `public/`. It compresses text, lets browsers keep hashed files, and answers page requests for unknown paths with `index.html`. Build before `neon deploy`, because the deploy uploads that file.

The build fails when browser code imports `neon.ts`, the source of a Function or a file under `server/` or `functions/`, or imports the API definition without `import type`.
