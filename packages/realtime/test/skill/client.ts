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
