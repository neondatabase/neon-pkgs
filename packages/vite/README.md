# @neon/vite

Vite plugin for a frontend that calls [Neon Functions](https://neon.com/docs/compute/functions/overview). It serves the Functions in `neon.ts` during development, gives the browser their URLs, and types calls to an [Effect](https://effect.website) `HttpApi` without shipping Effect.

This package is new, and its API can change before 1.0.

> **Requirements:** Node.js >= 20.19 and Vite 6, 7 or 8. `call` also needs `effect` `^4.1.0`, an optional peer.

```sh
npm install @neon/config
npm install --save-dev @neon/vite vite
```

Declare the Functions in `neon.ts`, and add the plugin:

```ts
// neon.ts
import { defineConfig } from "@neon/config/v1";

export default defineConfig({
  functions: {
    api: { name: "API", source: "functions/api.ts" },
    chat: { name: "Chat", source: "functions/chat.ts" },
  },
});
```

```ts
// vite.config.ts
import { neon } from "@neon/vite";
import { defineConfig } from "vite";

export default defineConfig({ plugins: [neon()] });
```

The plugin reads the closest `neon.ts`. Link a branch and pull its variables first, with `neon link` and `neon env pull`.

If your app has a command that prepares a branch and writes its variables, name it. Errors about missing variables then say to run it instead of `neon env pull`. It has to be safe to run again, because the error also appears when only `.env.local` is missing:

```ts
neon({ setupCommand: "npm run setup" });
```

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
- **HTTPS:** with `server.https`, the Functions use the same certificate, from file paths or content.

Startup stops, and names the variable, when one is missing, belongs to a branch other than the linked one, or is overridden by a different value in your shell.

A Function named `web` is the built frontend, so Vite takes its place. Python Functions are skipped with a warning.

### Variables from the environment

A script or a CI job can run the app with the variables of another branch, although `.env.local` and `.neon` are for the linked one. Set them all in the environment, with `NEON_ENV_SOURCE=process`:

```sh
neon env pull --branch preview --file .env.preview
# Add your own variables to .env.preview, in single quotes, then:
(set -a; . ./.env.preview; NEON_ENV_SOURCE=process npx vite)
```

The plugin then ignores `.env`, `.env.local` and `.neon`, in development and in a build. Startup stops, and names the variable, when the environment lacks one that `neon.ts` needs. `NEON_ENV_SOURCE` in `.env` or `.env.local` stops startup too.

Only the plugin ignores the files. Vite reads them for `VITE_*`. A `vite.config.ts` that calls `loadEnv` or `process.loadEnvFile()` can still take a value from them, and so can Bun, which loads them on its own.

### Tests

Tests that write to the linked branch need the variables of `.env.local`, for example with `loadEnv` in `vite.config.ts`:

```ts
import { neon } from "@neon/vite";
import { loadEnv } from "vite";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [neon()],
  test: { env: loadEnv("test", import.meta.dirname, "") },
});
```

Vitest then stops before the first test when the shell overrides some of the branch's variables, such as an exported `DATABASE_URL`. The tests would write to two databases. They run when the environment has every variable of another branch, as with `neon verify`, and in CI without a `.env.local`. To use another database on purpose, unset the variable in the shell and set it in `.env.test.local`.

With `NEON_ENV_SOURCE=process`, the tests run on whatever the environment says. They stop when it lacks one of the branch's variables and they would take that one from `.env.local`. Your own variables are not checked, so set them in the environment too.

## `functionUrl`

```ts
import { functionUrl } from "@neon/vite/client";

const reply = await fetch(`${functionUrl("chat")}/messages`, { method: "POST" });
```

| Where | `functionUrl("chat")` | `functionUrl("api")` | `functionUrl("web")` |
| --- | --- | --- | --- |
| Development | `http://localhost:8788` | `http://localhost:8787` | The origin that Vite serves |
| Build, `neon.ts` has a Function `web` | Its URL on the Neon branch | The same. For a page on a [custom domain](#custom-domains) of `web`, the custom domain of `api` | `APP_ORIGIN` |
| Build, [another host](#on-another-host) serves the pages | Its URL on the Neon branch | The origin of the page | `APP_ORIGIN` |

`functionUrl("web")` is the address of the pages, such as for a canonical link or a sitemap. It throws when the build had no `APP_ORIGIN`, which [`resolveAppOrigin`](#before-a-deploy) returns.

The examples here use `await` at the top level of a module. With its default `build.target`, Vite 6 refuses that in a build, so put the code in an `async` function there.

`api` is the Function with the session cookie, which browsers send only to the site of the page. Every other Function takes a [token](#asuser), which works from any site.

## `call`

`call` sends a request to the Function with the slug `api` and returns its JSON. It needs the `HttpApi` definition, exported as `api` from `shared/api.ts`:

```ts
// shared/api.ts
import { Schema } from "effect";
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from "effect/http-api";

export const api = HttpApi.make("app").add(
  HttpApiGroup.make("projects").add(
    HttpApiEndpoint.post("create", "/api/projects", {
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
- A field that the endpoint doesn't take is a type error, also for a variable. The error names every such field, as `NotTakenByTheEndpoint<"priority">`. The API would drop it without an error. Add the field to the endpoint, or pass only the fields that it takes.
- An optional field that the endpoint doesn't take passes the type check, such as one in `Partial<Task>`. In development, `call` throws when the JSON payload has it. A build sends it.
- Cookies are sent. A third argument takes `headers` and `signal`.
- An error status throws a `CallError` with `endpoint`, `status` and `body`.
- An endpoint that streams or answers with bytes is left out. Use `fetch` with `functionUrl`.
- An optional key stays optional. A handler that returns `undefined` for a `Schema.optional` key sends `null`, so leave the key out or use `Schema.optionalKey`.

For a definition in another file, set the path relative to `neon.ts`: `neon({ api: "contract/http.ts" })`.

## `asUser`

A page can stay open while its user signs out, or signs in as somebody else in another tab. `asUser` makes the requests of one user, and tells the page when they are no longer the one who is signed in:

```ts
import { asUser, call, functionUrl } from "@neon/vite/client";

const { user } = await call("session.read");
const ana = asUser(user.id, {
  onSessionEnd: () => window.location.assign("/"),
});

await ana.call("projects.create", { payload });
const reply = await ana.fetch(`${functionUrl("chat")}/messages`, { method: "POST" });
```

| Method | What it does |
| --- | --- |
| `call` | `call` with the header `x-expected-user-id` |
| `fetch` | `fetch` for a Function other than `api`. It sends the header and a bearer token, and refuses any other URL |
| `token` | The token that `fetch` sends, for a client that takes no `fetch`. Ask for it before each request |

The Functions have to do their part. For an Effect `HttpApi`, [`@neon/auth/effect`](https://github.com/neondatabase/neon-pkgs/tree/main/packages/auth#effect) from `@neon/auth` 0.10 does it. Its middleware `Authenticated` answers 401 and 412:

- In `api`, provide `Auth.layer({ origins })` and merge `Auth.routes`, which serves the token.
- In every other Function, provide `Authenticated.layerToken`.
- In both, merge `HttpRouter.cors`, with `credentials: true` in `api`.

Without it, do this in your own code:

- `api` compares `x-expected-user-id` with the user who is signed in, and answers 412 for another one. `onSessionEnd` runs once after that, or after a 401. The request still fails.

  ```ts
  const expected = request.headers.get("x-expected-user-id");
  if (expected !== null && expected !== user.id) {
    return Response.json({ _tag: "WrongUser" }, { status: 412 });
  }
  ```

- `api` serves `GET /api/auth/token`, which answers `{ "token": "<JWT>" }`. The token needs the claims `iat`, `exp` and `sub`, the ID of the user. Requests share it until a minute before it expires.
- Every other Function verifies the bearer token.
- A page on another origin needs CORS on every answer, also the 412 and also in development. Allow the origin `APP_ORIGIN` and the headers `content-type` and `x-expected-user-id`, plus credentials for `api` and the header `authorization` for the others.

## Build

`vite build` writes static files, or a server for an app with [TanStack Start](#tanstack-start). The URLs of one Neon branch are part of them, so each branch needs its own build. It uses the variables that `neon env pull` wrote for the linked branch. A dotenv file that sets `NEON_BRANCH_ID` has to agree with `.neon` and the environment. Without one, or with [`NEON_ENV_SOURCE=process`](#variables-from-the-environment), the environment decides, whatever `.neon` says.

When `neon.ts` declares a Function named `web`, it also writes that Function to its `source`:

```ts
// neon.ts
functions: {
  web: { name: "Web", source: "dist/web.mjs" },
  api: { name: "API", source: "functions/api.ts" },
}
```

`web` serves every file of the build, including images, fonts and `public/`. It compresses text, lets browsers keep hashed files, and answers page requests for unknown paths with `index.html`. An unknown path that ends in an extension, such as `/assets/old.js`, answers 404. So does a route such as `/users/ana.smith`, unless it ends with a slash. The scripts, images and `fetch` calls of a page get 404 for every unknown path, unless they ask for `text/html`. `vite` does the same in development. Build before `neon deploy`, because the deploy uploads that file.

The build fails when browser code imports `neon.ts`, the source of a Function or a file under `server/` or `functions/`, or imports the API definition without `import type`.

### TanStack Start

A [TanStack Start](https://tanstack.com/start) app needs no option. Add `neon()` to its plugins:

```ts
// vite.config.ts
import { neon } from "@neon/vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({ plugins: [tanstackStart(), react(), neon()] });
```

The Function `web` then serves the files and renders the pages. As in a [single-page app](#build), the scripts, images and `fetch` calls of a page get 404 for a path without a file, in development too. A route can end like a file, such as `/users/ana.smith`. A rendered page is compressed while it streams. It has `Cache-Control: no-store`, unless its route sets the header:

```tsx
import { call } from "@neon/vite/client";
import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/projects/$id")({
  loader: ({ params }) => call("published.project", { params }),
  headers: () => ({ "cache-control": "public, max-age=60" }),
  component: Project,
});
```

- **`call` works in a loader**, on the server and in the browser. On the server it requests `api` without the cookies of the visitor, so what it returns is the same for everybody. Render what depends on the user in the browser, with `ssr: false` on the route. After a 429, which Neon sends when an account has too many requests at once, the server tries a `GET` up to twice more within two seconds. Any other method is sent once, because an endpoint can answer 429 itself after a write.
- **The server renders as if nobody were signed in.** The request that Start gives to your code has no `cookie` and no `authorization` header, also when a proxy in front of `web` or the development server receives them.
- **Only a whole page is kept.** An answer with an error, 404 included, gets `no-store`, whatever its route says. So does a page with a component that failed on the server: React answers it with 200 and a hole that the browser fills. To know that, a page with a cache header of its own is sent once it is complete, and not while it streams. Data that never arrives delays the whole page.
- **The build and the development server refuse `createServerFn` and routes with `server.handlers`**, because only `api` gets the session. Add an endpoint there, and request it with `call`. For a file such as a sitemap, return a `Response` from a request middleware in `start.ts`. In development the page answers 500, and the terminal names the file. The check finds the usual spellings.
- **The build loads the server once.** It stops and names the line when a module that every page needs uses something that only a browser has, such as `window` at its top. Any other error there is a warning, because the deployed Function can have variables that the build doesn't.
- **In development, the time zone is UTC**, as on Neon. A date that is rendered without a `timeZone` then differs from the one in the browser, and React says so before the deploy. The Functions and the times in the terminal are in UTC too.
- **In development, `curl` shows why a component failed.** A client that sends no `Sec-Fetch-Dest` gets a 500 with the error in the HTML.

[On another host](#on-another-host), the page and `api` share an origin, so the server that renders the page receives the session cookie. By default it keeps the cookie there, server functions and server routes work, and the build says so in one line. For the rules above, set `anonymousPages`:

```ts
neon({ anonymousPages: true });
```

This protects from mistakes, and not from code that looks for the cookie on purpose. The host has the original request, and code can still reach it: on Vercel through `globalThis[Symbol.for("@vercel/request-context")]`, and with Nitro in a `server.ts` in the root of the app, or through `useRequest()` with `asyncContext`. A cache rule of the host that ignores the headers of a page also ignores `no-store`.

Add the plugin that Start documents for the host. The server requests `api` at its Neon URL, and the browser on the origin of the page. With the plugin of Cloudflare, `main` in the Wrangler configuration has to name a `server.ts` of the app, next to its router:

```ts
import handler from "@tanstack/react-start/server-entry";

export default { fetch: (request: Request) => handler.fetch(request) };
```

### On another host

Without a Function `web` in `neon.ts`, another host serves the pages. The build needs two variables there, which `neon env pull` writes for the branch:

```sh
NEON_BRANCH_ID=br-cool-lab-a1b2c3d4
NEON_FUNCTION_HOST_SUFFIX=.compute.c-2.us-east-2.aws.neon.tech
```

The host has to forward `/api/*` to `https://<NEON_BRANCH_ID>-api<NEON_FUNCTION_HOST_SUFFIX>` and keep the path. Make the rule from the variables, in the build if the host's rules can't read them, so that each preview calls its own branch. The page and `api` are then on one origin, and `api` has to accept that origin as its [`APP_ORIGIN`](#before-a-deploy). **A host that can't forward requests can't offer sign-in.**

- Every path of the API has to start with `/api/`. Vite stops and names an endpoint that does not, also in development.
- `call` says so when the host answers with a page instead of forwarding. `vite preview` does that, because it does not forward.
- Long streams and WebSockets belong in another Function. The browser calls that one directly, so they don't pass through the host. A Function takes 10 MiB at most, so larger files go [straight to Object Storage](https://neon.com/docs/storage/overview).

### Custom domains

Give `web` and `api` custom domains of one site, such as `example.com` and `api.example.com`. A page on `example.com` calls `api.example.com`. The same page on the Neon URL of `web` calls the Neon URL of `api`.

The `branch` function in `neon.ts` can give each branch its own domains. Choose the ones of `web` and `api` by the same condition, such as the name. With a `branch` function, the build also needs `NEON_BRANCH`, which `neon env pull` writes. It does not know the ID of the parent or the expiration date.

### Before a deploy

Browsers send the session cookie of `api` only from a page on the same site. A deploy script can check that, and gets the origin of the page:

```ts
import { resolveAppOrigin } from "@neon/vite/deploy";
import config from "../neon.ts";

process.env.APP_ORIGIN = resolveAppOrigin(config, {
  branch: { id: "br-cool-lab-a1b2c3d4", name: "main", isDefault: true, isProtected: false },
  origin: process.env.APP_ORIGIN,
});
```

A deployed Function has `APP_ORIGIN` only when `neon.ts` sets it, with `env: { APP_ORIGIN: { value: process.env.APP_ORIGIN, required: true } }`.

`neon branches get <branch> --output json` prints the fields of `branch` as `id`, `name`, `default` and `protected`.

- With `web`, it returns the custom domain or the URL of `web`, which it makes from `NEON_FUNCTION_HOST_SUFFIX`. It throws when `origin` is somewhere else, when only `web` has a custom domain, and when the two domains are different sites by the [public suffix list](https://publicsuffix.org), such as `one.co.uk` and `two.co.uk`.
- Without `web`, it returns `origin`, and throws when that is missing.
