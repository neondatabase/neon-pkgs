---
name: neon-vite
description: Use when a Vite app calls Neon Functions through @neon/vite, or when editing its neon.ts, its vite.config.ts, call, functionUrl or the CORS headers of its Functions.
---

# @neon/vite

`neon.ts`:

```ts
import { defineConfig } from "@neon/config/v1";

export default defineConfig({
	functions: { chat: { name: "Chat", source: "functions/chat.ts" } },
});
```

`vite.config.ts`:

```ts
import { neon } from "@neon/vite";
import { defineConfig } from "vite";

export default defineConfig({ plugins: [neon()] });
```

`functions/chat.ts`:

```ts
const cors = {
	"access-control-allow-origin": process.env.APP_ORIGIN ?? "",
	"access-control-allow-headers": "authorization, content-type",
};

export default async (request: Request) => {
	if (request.method === "OPTIONS") {
		return new Response(null, { status: 204, headers: cors });
	}
	const { text } = await request.json();
	return Response.json({ reply: `You said: ${text}` }, { headers: cors });
};
```

`web/chat.ts`:

```ts
import { functionUrl } from "@neon/vite/client";

export async function send(text: string) {
	const response = await fetch(functionUrl("chat"), {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ text }),
	});
	if (!response.ok) throw new Error(`chat answered ${response.status}`);
	return response.json();
}
```

`vite` also starts the Functions, so the app needs no second dev command and no variable with a Function's URL. The options, `call` for an Effect `HttpApi`, `asUser` and deployment are in the [README](../../README.md).

- In development every Function is on another origin than the page, `api` too, and the plugin adds no CORS headers. For `api`, also allow credentials, because `call` sends cookies.
- The plugin sets `APP_ORIGIN` in development only. For a deployed Function, set it in the `env` of that Function in `neon.ts`.
- `call` reaches only the Function with the slug `api`. Use `fetch` with `functionUrl` for every other one.
- A build contains the URLs of one branch. Build again for each branch, and before `neon deploy` when `neon.ts` has a Function `web`.
- A handler that returns `undefined` for a `Schema.optional` key sends `null`. Use `Schema.optionalKey`.
