import { ml_kem768_x25519 } from "@noble/post-quantum/hybrid.js";
import {
	AEAD_AES_256_GCM,
	KDF_HKDF_SHA256,
	KEM_MLKEM768_X25519,
} from "@panva/hpke-noble";
import Ajv2020 from "ajv/dist/2020.js";
import { CipherSuite } from "hpke";
import envelopeSchema from "../../../schema/realtime-query-capability-v3.schema.json";

export const ENVELOPE_INFO = "neon-realtime/envelope/v3";

export interface FixtureKey {
	readonly kid: string;
	readonly alg: string;
	readonly sk: string;
	readonly pub: string;
}

// The JavaScript suite on every runtime, so tests on a runtime where the SDK
// seals with Web Crypto check one implementation against the other.
export const testSuite = new CipherSuite(
	KEM_MLKEM768_X25519,
	KDF_HKDF_SHA256,
	AEAD_AES_256_GCM,
);

export function fromBase64Url(value: string): Uint8Array {
	return new Uint8Array(Buffer.from(value, "base64url"));
}

export function toBase64Url(value: Uint8Array): string {
	return Buffer.from(value).toString("base64url");
}

/** Public key of a fixture key, derived from its X-Wing seed. */
export function publicKeyOf(sk: string): Uint8Array {
	return ml_kem768_x25519.keygen(fromBase64Url(sk)).publicKey;
}

/** Open a v3 envelope with a fixture key; throws when HPKE open fails. */
export async function openEnvelope(
	envelope: string,
	key: Pick<FixtureKey, "sk">,
): Promise<{ readonly header: string; readonly plaintext: string }> {
	const [encodedHeader = "", encodedEnc = "", , encodedCiphertext = ""] =
		envelope.split(".");
	const plaintext = await testSuite.Open(
		await testSuite.DeserializePrivateKey(fromBase64Url(key.sk)),
		fromBase64Url(encodedEnc),
		fromBase64Url(encodedCiphertext),
		{
			info: new TextEncoder().encode(ENVELOPE_INFO),
			aad: new TextEncoder().encode(encodedHeader),
		},
	);
	return {
		header: Buffer.from(encodedHeader, "base64url").toString("utf8"),
		plaintext: new TextDecoder().decode(plaintext),
	};
}

/** Strict validator for the decoded `{protected, claims}` v3 contract. */
export function envelopeValidator() {
	const ajv = new Ajv2020({ strict: true, validateFormats: false });
	for (const keyword of [
		"x-hpkeCompact",
		"x-maxUtf8Bytes",
		"x-decodedMaxBytes",
		"x-invariants",
	]) {
		ajv.addKeyword(keyword);
	}
	return ajv.compile(envelopeSchema);
}
