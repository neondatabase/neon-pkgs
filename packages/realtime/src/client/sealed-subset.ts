import { validateSealedQuery } from "./sealed-query.js";

/**
 * JSON-compatible authorization to read a subset of one exact parent query.
 * Each execution obtains fresh rows. The grant can be reused until expiry,
 * including after renewal of the same parent query.
 *
 * @typeParam Row - The complete row produced by the parent query.
 */
export interface SealedSubset<Row> {
	/** Opaque encrypted bearer capability, transported over HTTPS. */
	readonly capability: string;
	/** Parent identity hint; the service independently validates the binding. */
	readonly parentQueryFingerprint: string;
	/** Capability expiry as Unix milliseconds. */
	readonly expiresAt: number;
	/** @internal Preserve live row types through JSON-aware framework types. */
	readonly __row?: string & { readonly __type: Row };
}

/** Validate public hints only; the service verifies the encrypted grant. */
export function validateSealedSubset<Row>(subset: SealedSubset<Row>): void {
	try {
		validateSealedQuery({
			capability: subset.capability,
			queryFingerprint: subset.parentQueryFingerprint,
			expiresAt: subset.expiresAt,
		});
	} catch (cause) {
		throw new Error("Invalid sealed subset", { cause });
	}
	if (new TextEncoder().encode(subset.capability).byteLength > 262_144)
		throw new Error(
			"Invalid sealed subset: capability exceeds the 262144-byte UTF-8 limit",
		);
}
