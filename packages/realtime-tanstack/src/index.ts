/**
 * Synchronize sealed live queries into TanStack DB collections.
 *
 * @module TanStack DB
 */

export type {
	RealtimeCollectionConfig,
	RealtimeCollectionOptions,
	RealtimeCollectionUtils,
} from "./collection-options.js";
export { realtimeCollectionOptions } from "./collection-options.js";
export { tanstackParsers } from "./parsers.js";
export type {
	SerializedSubsetDemand,
	SubsetDemand,
} from "./subset-demand/types.js";
