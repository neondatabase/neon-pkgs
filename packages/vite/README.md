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
- **HTTPS:** with `server.https`, the Functions use the same certificate, from file paths or content.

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
| Build | The Function's URL on the [Neon branch of the build](#build) |
| Build, with a custom domain in `neon.ts` for that branch | `https://` and the first custom domain |
| Build, with [`sameOrigin: ["api"]`](#when-the-host-forwards-requests) | The origin of the page |

## `call`

`call` sends a request to the Function with the slug `api` and returns its JSON. It needs the `HttpApi` definition, exported as `api` from `shared/api.ts`:

```ts
// shared/api.ts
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
| `fetch` | `fetch` for a Function other than `api`. It sends the header and a bearer token, and refuses a URL that is not on a Function |
| `token` | The token that `fetch` sends, for a client that takes no `fetch`. Ask for it before each request |

`api` has to do its part:

- It compares `x-expected-user-id` with the user who is signed in, and answers 412 with `{ "_tag": "WrongUser" }` for another one. `onSessionEnd` runs once after that, or after a 401. The request still fails.
- It serves `GET /api/auth/token`, which answers `{ "token": "<JWT>" }`. Requests share the token until a minute before it expires.

When the URL of a Function is the [origin of the page](#when-the-host-forwards-requests), `fetch` sends the token to every URL on that origin.

## Build

`vite build` writes static files that any host can serve. The URLs of one Neon branch are part of them, so each branch needs its own build, and the build prints the branch.

When `neon.ts` declares a Function named `web`, it also writes that Function to its `source`:

```ts
// neon.ts
functions: {
  web: { name: "Web", source: "dist/web.mjs" },
  api: { name: "API", source: "functions/api.ts" },
}
```

`web` serves every file of the build, including images, fonts and `public/`. It compresses text, lets browsers keep hashed files, and answers page requests for unknown paths with `index.html`. Build before `neon deploy`, because the deploy uploads that file.

The build fails when browser code imports `neon.ts`, the source of a Function or a file under `server/` or `functions/`, or imports the API definition without `import type`.

### The branch of a build

On your computer, the build uses the variables that `neon env pull` wrote for the linked branch. On another host, set two of them:

```sh
NEON_BRANCH_ID=br-cool-lab-a1b2c3d4
NEON_FUNCTION_HOST_SUFFIX=.compute.c-2.us-east-2.aws.neon.tech
```

When a dotenv file sets `NEON_BRANCH_ID`, it has to agree with `.neon` and with the environment, and the build stops otherwise. Without one, the environment decides, whatever `.neon` says.

### Custom domains

`customDomains` of a Function belong to the default branch, and the two variables don't say if that is the branch of the build. So the build asks the Neon CLI, and stops when it gets no answer. Outside your computer that needs the package `neon`, `NEON_API_KEY` and `NEON_PROJECT_ID`.

A host needs none of them when `neon.ts` chooses the domains by name and the host also sets `NEON_BRANCH`, the name of the branch. This works for previews too:

```ts
// neon.ts
export default defineConfig({
  functions: { api: { name: "API", source: "functions/api.ts" } },
  branch: ({ name }) => {
    if (name === "main") return { functions: { api: { customDomains: ["api.example.com"] } } };
    if (name.startsWith("pr-")) return { functions: { api: { customDomains: [`api-${name}.example.com`] } } };
    return {};
  },
});
```

Set the three variables together for each environment of the host, and for each preview that has a Neon branch of its own. A name of one branch with the ID of another gives the page the wrong domain.

### When the host forwards requests

Browsers send a session cookie only to the site of the page. A host can serve the page and forward `/api/*` to the Function, so that both are on one origin, also on a preview URL of the host:

```ts
// vite.config.ts
export default defineConfig({ plugins: [neon({ sameOrigin: ["api"] })] });
```

`functionUrl("api")` is then the origin of the page in a build, and `call` sends `/api/projects` there. So every route of `api` has to start with `/api/`, and the host has to keep the path. Development ignores the option.

The host forwards to the Function's own URL. It belongs to one Neon branch, so make it from the variables of the build, in a configuration file that is code or in the build command:

```ts
const { NEON_BRANCH_ID, NEON_FUNCTION_HOST_SUFFIX } = process.env;
const target = `https://${NEON_BRANCH_ID}-api${NEON_FUNCTION_HOST_SUFFIX}`;
```

Turn the option on only for the builds of that host, for example by a variable that the host sets: the page would look for `api` on its own origin everywhere, also when the Function `web` serves it.

### Before a deploy

Browsers send the session cookie of `api` only from a page on the same site. A deploy script can check that, and gets the origin of the page:

```ts
import { resolveAppOrigin } from "@neon/vite/deploy";
import config from "../neon.ts";

process.env.APP_ORIGIN = resolveAppOrigin(config, {
  branch: { id: "br-cool-lab-a1b2c3d4", name: "main", isDefault: true },
  origin: process.env.APP_ORIGIN,
});
```

`neon branches get <branch> --output json` prints the ID, the name and `default`, which is `isDefault`. When `neon.ts` chooses domains by `isProtected`, `parentId` or `expiresAt`, pass that too. The function returns `origin`, and otherwise the custom domain or the URL of `web`:

| Case | Result |
| --- | --- |
| `web` and `api` are on different sites by the [public suffix list](https://publicsuffix.org), such as `one.co.uk` and `two.co.uk`, or only one has a custom domain | Throws |
| `origin` is not where `web` is | Throws |
| No `web`, and `api` has no custom domain on the site of `origin` | Warns, because sign-in then needs a host that forwards requests |

On a branch other than the default one, it returns an `origin` without these checks.
