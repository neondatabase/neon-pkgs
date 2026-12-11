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
	 * @internal A scalar phantom keeps JSON-aware framework types from
	 * serializing the live row type. This property is not present at runtime.
	 */
	readonly __row?: string & { readonly __type: Row };
}

export function validateSealedQuery<Row>(query: SealedLiveQuery<Row>): void {
	if (
		!query ||
		typeof query.capability !== "string" ||
		!validCapabilityShape(query.capability) ||
		typeof query.queryFingerprint !== "string" ||
		!/^[0-9a-f]{64}$/.test(query.queryFingerprint) ||
		!Number.isSafeInteger(query.expiresAt) ||
		query.expiresAt <= 0
	) {
		throw new Error("Invalid sealed live query");
	}
}

// Any HPKE suite with v 3, as the proxy routes it: the client never opens an
// envelope, so a newer suite from the server must pass an older bundle.
function isEnvelopeHeader(header: Record<string, unknown>): boolean {
	return (
		typeof header.alg === "string" &&
		header.alg.length > "HPKE-".length &&
		header.alg.startsWith("HPKE-") &&
		header.v === 3
	);
}

/** Whether a capability is a v3 envelope rather than a legacy token. */
export function isEnvelopeCapability(capability: string): boolean {
	try {
		const header = capabilityHeader(capability.split(".")[0] ?? "");
		return header !== undefined && isEnvelopeHeader(header);
	} catch {
		return false;
	}
}

/**
 * Check only the public framing: a v1/v2 `dir` JWE, or a v3 HPKE envelope.
 * Everything past the header stays opaque to the client.
 */
function validCapabilityShape(capability: string): boolean {
	try {
		const segments = capability.split(".");
		if (segments.length !== 5) return false;
		const [encodedHeader, second, third, fourth, fifth] = segments;
		if (!encodedHeader || !fourth) return false;
		const header = capabilityHeader(encodedHeader);
		if (!header) return false;
		const keys = Object.keys(header).sort().join(",");
		if (header.alg === "dir") {
			return (
				second === "" &&
				!!third &&
				!!fifth &&
				keys === "alg,enc,v" &&
				header.enc === "A256GCM" &&
				(header.v === 1 || header.v === 2)
			);
		}
		if (isEnvelopeHeader(header)) {
			// enc in segment 2; segments 3 and 5 are empty.
			return (
				!!second &&
				third === "" &&
				fifth === "" &&
				keys === "alg,kid,v" &&
				typeof header.kid === "string" &&
				header.kid !== ""
			);
		}
		return false;
	} catch {
		return false;
	}
}

function capabilityHeader(
	encodedHeader: string,
): Record<string, unknown> | undefined {
	const header = JSON.parse(
		decodeAscii(decodeBase64Url(encodedHeader)),
	) as unknown;
	return isRecord(header) ? header : undefined;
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
