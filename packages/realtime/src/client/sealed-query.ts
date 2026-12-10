import { decodeBase64 } from "./base64.js";

/**
 * JSON-compatible sealed representation of one exact live query.
 *
 * The query is a short-lived bearer credential. Transport it over
 * HTTPS and do not put it in URLs, logs, or persistent browser storage.
 *
 * @typeParam Row - Row produced by the sealed query.
 */
export interface SealedLiveQuery<Row> {
	/** Opaque encrypted bearer capability. */
	readonly capability: string;
	/** Stable identity used to prevent accidentally renewing a different query. */
	readonly queryFingerprint: string;
	/** Capability expiry as Unix milliseconds. */
	readonly expiresAt: number;
	/**
	 * Capability issue time as Unix milliseconds. For a capability received
	 * soon after it was issued, the client uses the lifetime,
	 * `expiresAt - issuedAt`, to avoid acting late when its own clock is behind
	 * the issuer's. It cannot help a capability that was already old when
	 * received. Optional; capabilities sealed by earlier SDK versions do not
	 * have it.
	 */
	readonly issuedAt?: number;
	/**
	 * @internal A scalar phantom keeps JSON-aware framework types from
	 * serializing the live row type. This property is not present at runtime.
	 */
	readonly __row?: string & { readonly __type: Row };
}

export function validateSealedQuery<Row>(query: SealedLiveQuery<Row>): void {
	if (
		!query ||
		typeof query.capability !== "string" ||
		!validCompactJweHeader(query.capability) ||
		typeof query.queryFingerprint !== "string" ||
		!/^[0-9a-f]{64}$/.test(query.queryFingerprint) ||
		!Number.isSafeInteger(query.expiresAt) ||
		query.expiresAt <= 0 ||
		(query.issuedAt !== undefined &&
			(!Number.isSafeInteger(query.issuedAt) ||
				query.issuedAt < 0 ||
				query.issuedAt >= query.expiresAt))
	) {
		throw new Error("Invalid sealed live query");
	}
}

function validCompactJweHeader(capability: string): boolean {
	try {
		const segments = capability.split(".");
		if (
			segments.length !== 5 ||
			segments[1] !== "" ||
			segments.some((part, index) => index !== 1 && !part)
		)
			return false;
		const encodedHeader = segments[0];
		if (!encodedHeader) return false;
		const header = JSON.parse(
			decodeAscii(decodeBase64Url(encodedHeader)),
		) as unknown;
		return (
			isRecord(header) &&
			Object.keys(header).sort().join(",") === "alg,enc,v" &&
			header.alg === "dir" &&
			header.enc === "A256GCM" &&
			(header.v === 1 || header.v === 2)
		);
	} catch {
		return false;
	}
}

function decodeAscii(value: Uint8Array): string {
	let decoded = "";
	for (const byte of value) {
		if (byte > 0x7f) throw new Error();
		decoded += String.fromCharCode(byte);
	}
	return decoded;
}

function decodeBase64Url(value: string): Uint8Array {
	if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error();
	const standard = value.replace(/-/g, "+").replace(/_/g, "/");
	return decodeBase64(standard + "=".repeat((4 - (standard.length % 4)) % 4));
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
