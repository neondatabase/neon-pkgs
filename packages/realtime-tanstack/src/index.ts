/**
 * Synchronize sealed live queries into TanStack DB collections.
 *
 * @module TanStack DB
 */

export type {
	OnDemandRealtimeCollectionConfig,
	RealtimeCollectionConfig,
	RealtimeCollectionOptions,
	RealtimeCollectionUtils,
} from "./collection-options.js";
export { realtimeCollectionOptions } from "./collection-options.js";
export { tanstackParsers } from "./parsers.js";
export type { RealtimeClientOptions } from "./realtime-client.js";
export { createRealtimeClient } from "./realtime-client.js";
export type {
	SerializedSubsetDemand,
	SubsetDemand,
} from "./subset-demand/types.js";
export type { SealSubsetFn } from "./subset-loader.js";
