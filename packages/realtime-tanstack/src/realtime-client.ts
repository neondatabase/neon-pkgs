import {
	type RealtimeClientOptions as CoreRealtimeClientOptions,
	createRealtimeClient as createCoreRealtimeClient,
	type RealtimeClient,
} from "@neon/realtime/client";

import { tanstackParsers } from "./parsers.js";

/** Options for a Realtime client with TanStack DB parser defaults. */
export type RealtimeClientOptions = Omit<CoreRealtimeClientOptions, "wrapper">;

/**
 * Create a Realtime client for TanStack DB collections.
 *
 * Applies {@link tanstackParsers} by default. Entries in `options.parsers`
 * override the preset for individual PostgreSQL types. The returned client
 * can be shared across collections and uses the core client's connection lifecycle.
 *
 * @example
 * ```ts
 * import { createRealtimeClient } from "@neon/realtime-tanstack";
 *
 * const client = createRealtimeClient({ url: "wss://live.neon.tech/..." });
 * ```
 */
export function createRealtimeClient(
	options: RealtimeClientOptions,
): RealtimeClient {
	const clientOptions = {
		...options,
		parsers: { ...tanstackParsers, ...options.parsers },
		wrapper: "tanstack_db" as const,
	};
	return createCoreRealtimeClient(clientOptions);
}
