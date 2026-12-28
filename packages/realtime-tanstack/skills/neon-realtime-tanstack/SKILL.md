---
name: neon-realtime-tanstack
description: Use when writing or fixing a TanStack DB collection that uses @neon/realtime-tanstack, such as realtimeCollectionOptions, refreshQuery or awaitTxId, or when such a collection stops updating or a mutation never settles.
---

# @neon/realtime-tanstack

The server seals the query with `@neon/realtime/server`. The skill in `@neon/realtime` shows how.

```ts
import type { SealedLiveQuery } from "@neon/realtime/client";
import {
	createRealtimeClient,
	realtimeCollectionOptions,
} from "@neon/realtime-tanstack";
import { createCollection } from "@tanstack/db";

interface Note {
	id: string;
	body: string;
	created_at: string;
}

async function post<Result>(path: string, body?: Note): Promise<Result> {
	const response = await fetch(path, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	if (!response.ok) throw new Error(`${path} answered ${response.status}`);
	return response.json();
}

// The endpoint returns `realtime.seal({ query })` from `@neon/realtime/server`.
const sealNotes = () => post<SealedLiveQuery<Note>>("/api/notes/live");

// `url` is NEON_REALTIME_URL. Use one client for the whole app.
export async function createNotes(url: string) {
	return createCollection(
		realtimeCollectionOptions({
			id: "notes",
			client: createRealtimeClient({ url }),
			query: await sealNotes(),
			refreshQuery: sealNotes,
			getKey: (note) => note.id,
			onInsert: async ({ transaction, collection }) => {
				const note = transaction.mutations[0].modified;
				// insert into notes … returning pg_current_xact_id()::text as txid
				const { txid } = await post<{ txid: string }>(
					"/api/notes",
					note,
				);
				await collection.utils.awaitTxId(txid, 10_000);
			},
		}),
	);
}
```

- Without `refreshQuery`, the collection stops updating when its query expires, after about a minute. Its `status` stays `ready`, and only `collection.health.failureReason` says so.
- `awaitTxId` waits forever without a timeout. Take the `txid` from the transaction that writes, and skip the call when the write changed no row.
- Import `createRealtimeClient` from this package. The one in `@neon/realtime/client` returns other JavaScript types.
- A `timestamptz`, `timestamp` or `date` is text, so an optimistic row needs a string there. The other types are in the README under [PostgreSQL-compatible value representations](../../README.md#postgresql-compatible-value-representations).
- The collection ignores the `order by` of the SQL. Sort in the TanStack DB query.
