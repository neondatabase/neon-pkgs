---
name: neon-realtime-sdk
description: Use when writing or fixing code that imports @neon/realtime or @neon/realtime-react, such as createRealtime, rawSql, createRealtimeClient or subscribe, or when live rows stop updating or a subscription reports "upstream rejected".
---

# @neon/realtime

`neon env pull --service postgres,realtime` writes the variables below. The browser gets only `NEON_REALTIME_URL`.

On the server:

```ts
import { createRealtime, rawSql } from "@neon/realtime/server";

export interface Note {
	id: string;
	body: string;
}

const realtime = createRealtime({
	secret: process.env.NEON_REALTIME_SECRET ?? "",
	db: new URL(process.env.DATABASE_URL ?? "").pathname.slice(1),
});

// `POST /api/notes/live` answers with this object as JSON. Take `userId` from the
// session there: whoever holds the object can read the rows.
export const sealNotes = (userId: string) =>
	realtime.seal({
		query: rawSql<Note>("select id, body from notes where author = $1", [
			userId,
		]),
	});
```

In the browser. With TanStack DB, load the skill `@neon/realtime-tanstack#neon-realtime-tanstack` for this part. With React, use `useLiveQuery` from `@neon/realtime-react` and pass it `refreshQuery`, which replaces `autoRenew()`.

```ts
import {
	createRealtimeClient,
	type RealtimeClient,
	type SealedLiveQuery,
} from "@neon/realtime/client";
import type { Note } from "./server";

// `url` is NEON_REALTIME_URL. Create one client and share it in the whole app.
export const connect = (url: string) => createRealtimeClient({ url });

async function seal({ signal }: { signal?: AbortSignal } = {}) {
	const response = await fetch("/api/notes/live", { method: "POST", signal });
	if (!response.ok) throw new Error(`sealing failed: ${response.status}`);
	const query: SealedLiveQuery<Note> = await response.json();
	return query;
}

export function watchNotes(
	client: RealtimeClient,
	show: (notes: readonly Note[]) => void,
	fail: (error: Error) => void,
) {
	const subscription = client.subscribe({ sealer: { seal } });
	subscription.autoRenew();
	subscription.onChange(({ data, error }) => {
		if (error) fail(error);
		else if (data) show(data);
	});
	return () => subscription.unsubscribe();
}
```

- A sealed query expires after about a minute. Without `autoRenew()` the subscription then has the status `stale`, no error, and rows that no longer change.
- `upstream rejected` hides the database error. `createRealtime({ debugMode: true })` shows it. Use that in development only.
- A live query can't use `now()`. Pass the time as a parameter, with `pgParam.timestamptz(date)`.
- A live query can't read a table with row-level security. Select the rows of the user in the `where` clause.
- [PostgreSQL result values](../../README.md#postgresql-result-values) in the README says which JavaScript type each column has.
