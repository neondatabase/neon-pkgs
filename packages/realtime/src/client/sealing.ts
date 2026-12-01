import type { SealedLiveQuery } from "./sealed-query.js";
import type { SealedSubset } from "./sealed-subset.js";

/** One or more values, without a mutable array requirement. */
export type NonEmptyArray<T> = readonly [T, ...T[]];

/** The shared endpoint envelope. Its demand format belongs to the application. */
export type QuerySealingRequest<Demand = unknown> =
	| { readonly type: "query" }
	| ([Demand] extends [never]
			? never
			: { readonly type: "subset"; readonly demand: Demand });

/** JSON-compatible data returned by a shared sealing endpoint. */
export type QuerySealingResponse<Row> =
	| SealedLiveQuery<Row>
	| NonEmptyArray<SealedSubset<Row>>;

/** Cancellation travels alongside the envelope, rather than inside it. */
export interface QuerySealingOptions {
	readonly signal?: AbortSignal;
}

/** Application transport: handles authentication, serialization and errors. */
export type QuerySealingTransport<Row, Demand = unknown> = (
	body: QuerySealingRequest<Demand>,
	options: QuerySealingOptions,
) => Promise<QuerySealingResponse<Row>>;

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isSealedValue(
	value: unknown,
	fingerprint: "queryFingerprint" | "parentQueryFingerprint",
): boolean {
	return (
		isRecord(value) &&
		typeof value.capability === "string" &&
		value.capability.length > 0 &&
		typeof value[fingerprint] === "string" &&
		/^[0-9a-f]{64}$/.test(value[fingerprint]) &&
		typeof value.expiresAt === "number" &&
		Number.isSafeInteger(value.expiresAt) &&
		value.expiresAt > 0
	);
}

export function isSealedSubsets<Row>(
	value: unknown,
): value is NonEmptyArray<SealedSubset<Row>> {
	if (!Array.isArray(value) || value.length === 0) return false;
	for (const subset of value) {
		if (!isSealedValue(subset, "parentQueryFingerprint")) return false;
	}
	return true;
}
