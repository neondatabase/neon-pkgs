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
