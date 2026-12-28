---
name: neon-realtime-tanstack
description: Use when writing or fixing a TanStack DB collection that uses @neon/realtime-tanstack, such as realtimeCollectionOptions, refreshQuery or awaitTxId, or when such a collection stops updating or a mutation never settles.
---

# @neon/realtime-tanstack

`/api/notes/live` seals the query as the skill `@neon/realtime#neon-realtime-sdk` shows.

```ts
import type { RealtimeClient, SealedLiveQuery } from "@neon/realtime/client";
import {
	createRealtimeClient,
	realtimeCollectionOptions,
} from "@neon/realtime-tanstack";
import { createCollection } from "@tanstack/db";

interface Note {
	id: string;
	body: string;
}

// `url` is NEON_REALTIME_URL. Create one client and share it in the whole app.
export const connect = (url: string) => createRealtimeClient({ url });

async function post<Result>(path: string, body?: Note[]): Promise<Result> {
	const response = await fetch(path, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	if (!response.ok) throw new Error(`${path} answered ${response.status}`);
	return response.json();
}

const sealNotes = () => post<SealedLiveQuery<Note>>("/api/notes/live");

// Call it once, and share the collection too.
export async function createNotes(client: RealtimeClient) {
	return createCollection(
		realtimeCollectionOptions({
			id: "notes",
			client,
			query: await sealNotes(),
			refreshQuery: sealNotes,
			getKey: (note) => note.id,
			onInsert: async ({ transaction, collection }) => {
				const notes = transaction.mutations.map(
					({ modified }) => modified,
				);
				// Inserts them in one transaction and answers with its
				// `select pg_current_xact_id()::text as txid`.
				const { txid } = await post<{ txid: string }>(
					"/api/notes",
					notes,
				);
				await collection.utils.awaitTxId(txid, 10_000);
			},
		}),
	);
}
```

- Without `refreshQuery`, the collection stops updating when its query expires, after about a minute. Its `status` stays `ready`, and only `collection.health.failureReason` says so.
- Without a timeout, `awaitTxId` never settles when the transaction doesn't reach the query. Skip the call when the write changed no row.
- Import `createRealtimeClient` from this package. The one in `@neon/realtime/client` returns other JavaScript types.
- A `timestamptz`, `timestamp` or `date` is text, so an optimistic row needs a string there. The other types are in the README under [PostgreSQL-compatible value representations](../../README.md#postgresql-compatible-value-representations).
- The collection ignores the `order by` of the SQL. Sort in the TanStack DB query.
