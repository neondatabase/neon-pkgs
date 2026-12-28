---
name: neon-realtime-sdk
description: Use when writing or fixing code that imports @neon/realtime, such as createRealtime, rawSql, createRealtimeClient or subscribe, or when live rows stop updating or a subscription reports "upstream rejected".
---

# @neon/realtime

An app with TanStack DB uses the client of `@neon/realtime-tanstack` and its skill instead of the client below.

On the server:

```ts
import { createRealtime, rawSql } from "@neon/realtime/server";

export interface Note {
	id: number;
	body: string;
}

const realtime = createRealtime({
	secret: process.env.NEON_REALTIME_SECRET ?? "",
	db: new URL(process.env.DATABASE_URL ?? "").pathname.slice(1),
});

// `POST /api/notes/live` answers with this object as JSON.
export const sealNotes = (userId: string) =>
	realtime.seal({
		query: rawSql<Note>("select id, body from notes where author = $1", [
			userId,
		]),
	});
```

In the browser:

```ts
import {
	createRealtimeClient,
	type SealedLiveQuery,
} from "@neon/realtime/client";
import type { Note } from "./server";

async function seal({ signal }: { signal?: AbortSignal } = {}) {
	const response = await fetch("/api/notes/live", { method: "POST", signal });
	if (!response.ok) throw new Error(`sealing failed: ${response.status}`);
	const query: SealedLiveQuery<Note> = await response.json();
	return query;
}

// `url` is NEON_REALTIME_URL. Use one client for the whole app.
export function watchNotes(
	url: string,
	show: (notes: readonly Note[]) => void,
	fail: (error: Error) => void,
) {
	const client = createRealtimeClient({ url });
	const subscription = client.subscribe({ sealer: { seal } });
	subscription.autoRenew();
	subscription.onChange(({ data, error }) => {
		if (error) fail(error);
		else if (data) show(data);
	});
	return () => client.close();
}
```

- A sealed query expires after about a minute. Without `autoRenew()` the subscription then has the status `stale`, no error, and rows that no longer change. A `sealer` alone does not renew.
- `upstream rejected` hides the database error. `createRealtime({ debugMode: true })` shows it. Use that in development only.
- A live query can't use `now()`. Pass the time as a parameter, with `pgParam.timestamptz(date)`, because a bare `Date` is refused.
- A live query can't read a table with row-level security. Select the rows of the user in the `where` clause.
- [PostgreSQL result values](../../README.md#postgresql-result-values) in the README says which JavaScript type each column has.
