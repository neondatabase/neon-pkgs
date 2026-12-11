import {
	AEAD_AES_256_GCM,
	CipherSuite,
	KDF_HKDF_SHA256,
	KEM_MLKEM768_X25519,
	type Key,
} from "hpke";
import { encodeBase64Url, encodeHex, utf8 } from "./crypto.js";
import type { RealtimeQueryCapabilityV3 } from "./schema/realtime-query-capability-v3.gen.js";

export const ENVELOPE_ALG = "HPKE-XWING-SHA256-A256GCM";
const ENVELOPE_INFO = utf8("neon-realtime/envelope/v3");
const MAX_ENVELOPE_BYTES = 256 * 1024;
// ML-KEM-768's encapsulation key (1152 bytes of packed 12-bit coefficients,
// then a 32-byte seed), then X25519's 32-byte public key.
const XWING_PUBLIC_KEY_BYTES = 1216;
const MLKEM_COEFFICIENT_BYTES = 1152;
const MLKEM_PUBLIC_KEY_BYTES = 1184;
const MLKEM_Q = 3329;
// X25519 public values of small order, as libsodium lists them, with the top
// bit cleared since X25519 ignores it. Sealing to one gives an all-zero shared
// secret, which both suites refuse.
const LOW_ORDER_X25519 = new Set([
	"0000000000000000000000000000000000000000000000000000000000000000",
	"0100000000000000000000000000000000000000000000000000000000000000",
	"e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800",
	"5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157",
	"ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
	"edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
	"eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
]);

export type EnvelopeHeader = RealtimeQueryCapabilityV3["protected"];
export type EnvelopeClaims = RealtimeQueryCapabilityV3["claims"];

/** The login the proxy checks, as sealed into `auth`. */
export interface EnvelopeLogin {
	readonly user: string;
	readonly credential: string;
}

/** A branch public key the SDK seals to. */
export interface EnvelopeKey {
	readonly kid: string;
	/** The X-Wing public key, checked with {@link isXWingPublicKey}. */
	readonly publicKey: Uint8Array;
}

/**
 * Whether `key` is an X-Wing public key the SDK can seal to: 1216 bytes, every
 * ML-KEM coefficient below q (FIPS 203's encapsulation key check), and an
 * X25519 part that isn't of small order. Web Crypto checks the coefficients on
 * import, but the JavaScript suite only once it seals, so checking here treats
 * a key the same on every runtime.
 */
export function isXWingPublicKey(key: Uint8Array): boolean {
	if (key.length !== XWING_PUBLIC_KEY_BYTES) return false;
	for (let i = 0; i < MLKEM_COEFFICIENT_BYTES; i += 3) {
		const b0 = key[i] as number;
		const b1 = key[i + 1] as number;
		const b2 = key[i + 2] as number;
		if ((b0 | ((b1 & 0x0f) << 8)) >= MLKEM_Q) return false;
		if (((b1 >> 4) | (b2 << 4)) >= MLKEM_Q) return false;
	}
	const x25519 = key.slice(MLKEM_PUBLIC_KEY_BYTES);
	x25519[31] = (x25519[31] as number) & 0x7f;
	return !LOW_ORDER_X25519.has(encodeHex(x25519));
}

let nativeSuite: CipherSuite | undefined;
let fallbackSuite: Promise<CipherSuite> | undefined;

/**
 * HPKE base mode, X-Wing (MLKEM768-X25519), HKDF-SHA256, AES-256-GCM. It runs
 * on Web Crypto where the runtime has ML-KEM and X25519 there, and elsewhere
 * (Node 22, for one) in JavaScript from @panva/hpke-noble, loaded only then.
 * The key has passed isXWingPublicKey, so if Web Crypto can't build the suite
 * or import the key, however it fails, this runtime can't do X-Wing there.
 * Sealing errors other than NotSupportedError aren't retried.
 */
async function hpkeSeal(
	publicKey: Uint8Array,
	plaintext: Uint8Array,
	aad: Uint8Array,
): Promise<{ readonly enc: Uint8Array; readonly ciphertext: Uint8Array }> {
	if (!fallbackSuite) {
		let key: Key | undefined;
		try {
			nativeSuite ??= new CipherSuite(
				KEM_MLKEM768_X25519,
				KDF_HKDF_SHA256,
				AEAD_AES_256_GCM,
			);
			key = await nativeSuite.DeserializePublicKey(publicKey);
		} catch {
			// Falls back below.
		}
		if (nativeSuite && key) {
			try {
				return await sealTo(nativeSuite, key, plaintext, aad);
			} catch (error) {
				// By name, as a DOMException from another realm isn't an Error here.
				if (
					(error as { name?: unknown } | null)?.name !==
					"NotSupportedError"
				) {
					throw error;
				}
			}
		}
		fallbackSuite ??= import("@panva/hpke-noble").then(
			(noble) =>
				new CipherSuite(
					noble.KEM_MLKEM768_X25519,
					noble.KDF_HKDF_SHA256,
					noble.AEAD_AES_256_GCM,
				),
		);
	}
	const suite = await fallbackSuite;
	return sealTo(
		suite,
		await suite.DeserializePublicKey(publicKey),
		plaintext,
		aad,
	);
}

async function sealTo(
	suite: CipherSuite,
	key: Key,
	plaintext: Uint8Array,
	aad: Uint8Array,
) {
	const { encapsulatedSecret, ciphertext } = await suite.Seal(
		key,
		plaintext,
		{
			info: ENVELOPE_INFO,
			aad,
		},
	);
	return { enc: encapsulatedSecret, ciphertext };
}

/**
 * Seal claims to a branch key as a five-segment v3 envelope. The base64url
 * header text is the associated data, so the header cannot be changed.
 */
export async function sealEnvelope(
	key: EnvelopeKey,
	claims: EnvelopeClaims,
): Promise<string> {
	const header: EnvelopeHeader = { alg: ENVELOPE_ALG, kid: key.kid, v: 3 };
	const encodedHeader = encodeBase64Url(utf8(JSON.stringify(header)));
	const { enc, ciphertext } = await hpkeSeal(
		key.publicKey,
		utf8(JSON.stringify(claims)),
		utf8(encodedHeader),
	);
	const envelope = [
		encodedHeader,
		encodeBase64Url(enc),
		"",
		encodeBase64Url(ciphertext),
		"",
	].join(".");
	if (utf8(envelope).length > MAX_ENVELOPE_BYTES) {
		throw new Error("Live-query capability exceeds the size limit");
	}
	return envelope;
}
