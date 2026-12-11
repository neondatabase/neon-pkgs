import { readFileSync } from "node:fs";

import {
	AEAD_ChaCha20Poly1305,
	KDF_HKDF_SHA256,
	KEM_MLKEM768_X25519 as NOBLE_XWING,
} from "@panva/hpke-noble";
import { CipherSuite, KEM_MLKEM768_X25519, NotSupportedError } from "hpke";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type EnvelopeClaims,
	isXWingPublicKey,
	sealEnvelope,
} from "./envelope.js";
import {
	ENVELOPE_INFO,
	type FixtureKey,
	fromBase64Url,
	openEnvelope,
	publicKeyOf,
	testSuite,
	toBase64Url,
} from "./envelope.test-helpers.js";
import { createEnvelopeIssuer } from "./issuer.js";
import { importRealtimePublicKey } from "./keys.js";
import vectors from "./xwing.test-vectors.json";

const hex = (value: string) => new Uint8Array(Buffer.from(value, "hex"));
const toHex = (value: Uint8Array) => Buffer.from(value).toString("hex");

interface Fixtures {
	readonly now: number;
	readonly keys: readonly FixtureKey[];
	readonly valid: readonly {
		readonly name: string;
		readonly envelope: string;
		readonly claims: EnvelopeClaims;
	}[];
}

const fixtures = JSON.parse(
	readFileSync(
		new URL(
			"../../../schema/realtime-envelope-v3.fixtures.json",
			import.meta.url,
		),
		"utf8",
	),
) as Fixtures;
const primary = fixtures.keys[0] as FixtureKey;

function fixtureByName(name: string) {
	const fixture = fixtures.valid.find((entry) => entry.name === name);
	if (!fixture) throw new Error(`missing fixture ${name}`);
	return fixture;
}

/** Whether this runtime's Web Crypto has what `hpke`'s X-Wing needs. */
async function webCryptoHasXWing(): Promise<boolean> {
	try {
		await KEM_MLKEM768_X25519().DeserializePrivateKey(
			new Uint8Array(32),
			false,
		);
		return true;
	} catch {
		return false;
	}
}

const kems = [
	["JavaScript", NOBLE_XWING] as const,
	...((await webCryptoHasXWing())
		? [["Web Crypto", KEM_MLKEM768_X25519] as const]
		: []),
];

describe("X-Wing", () => {
	it("derives each X-Wing draft public key from its seed", () => {
		for (const vector of vectors.xwing.vectors) {
			expect(toHex(publicKeyOf(toBase64Url(hex(vector.seed))))).toBe(
				vector.pk,
			);
		}
	});

	it.each(
		kems,
	)("decapsulates each X-Wing draft ciphertext with %s", async (_, factory) => {
		const kem = factory();
		for (const vector of vectors.xwing.vectors) {
			const key = await kem.DeserializePrivateKey(
				hex(vector.seed),
				false,
			);
			expect(toHex(await kem.Decap(hex(vector.ct), key, undefined))).toBe(
				vector.ss,
			);
		}
	});

	it.each(
		kems,
	)("opens the draft-ietf-hpke-pq vector for MLKEM768-X25519, HKDF-SHA256 with %s", async (_, kem) => {
		// The closest published vector: the same KEM and KDF, so the same key
		// schedule apart from the AEAD.
		const { hpke } = vectors;
		const suite = new CipherSuite(
			kem,
			KDF_HKDF_SHA256,
			AEAD_ChaCha20Poly1305,
		);
		expect([suite.KEM.id, suite.KDF.id, suite.AEAD.id]).toEqual([
			hpke.kem_id,
			hpke.kdf_id,
			hpke.aead_id,
		]);
		const plaintext = await suite.Open(
			await suite.DeserializePrivateKey(hex(hpke.skRm)),
			hex(hpke.enc),
			hex(hpke.encryption.ct),
			{ info: hex(hpke.info), aad: hex(hpke.encryption.aad) },
		);
		expect(toHex(plaintext)).toBe(hpke.encryption.pt);
	});

	it("accepts only 1216-byte public keys whose ML-KEM coefficients are below q", () => {
		const valid = hex(vectors.xwing.vectors[0]?.pk ?? "");
		expect(isXWingPublicKey(valid)).toBe(true);
		expect(isXWingPublicKey(valid.subarray(0, 1215))).toBe(false);
		expect(isXWingPublicKey(Uint8Array.from([...valid, 0]))).toBe(false);
		// q = 3329 = 0xd01 as the first coefficient: its low byte, then the low
		// nibble of the next byte.
		const firstAtQ = Uint8Array.from(valid);
		firstAtQ[0] = 0x01;
		firstAtQ[1] = ((firstAtQ[1] as number) & 0xf0) | 0x0d;
		expect(isXWingPublicKey(firstAtQ)).toBe(false);
		firstAtQ[0] = 0x00;
		expect(isXWingPublicKey(firstAtQ)).toBe(true);
		// q as the last coefficient: a high nibble, then the last byte.
		const lastAtQ = Uint8Array.from(valid);
		lastAtQ[1150] = ((lastAtQ[1150] as number) & 0x0f) | 0x10;
		lastAtQ[1151] = 0xd0;
		expect(isXWingPublicKey(lastAtQ)).toBe(false);
	});

	// The X25519 values of small order: 0, 1, the two points of order 8, and
	// p - 1, p and p + 1, little-endian.
	const LOW_ORDER = [
		"0000000000000000000000000000000000000000000000000000000000000000",
		"0100000000000000000000000000000000000000000000000000000000000000",
		"e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800",
		"5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157",
		"ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
		"edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
		"eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
	].flatMap((value) => {
		const withTopBit = hex(value);
		withTopBit[31] = (withTopBit[31] as number) | 0x80;
		return [hex(value), withTopBit];
	});

	it.each(
		LOW_ORDER.map((value) => [toHex(value), value] as const),
	)("refuses an X25519 part of small order, %s, which can't be sealed to", async (_, value) => {
		const key = hex(vectors.xwing.vectors[0]?.pk ?? "");
		key.set(value, 1184);
		expect(isXWingPublicKey(key)).toBe(false);
		await expect(
			testSuite.Seal(
				await testSuite.DeserializePublicKey(key),
				new Uint8Array(1),
			),
		).rejects.toThrow();
	});
});

describe("Realtime envelope v3 sealing", () => {
	// X-Wing's encapsulation is random, so an envelope can't match a fixture
	// byte for byte. Its header and plaintext still must.
	it.each(
		fixtures.valid.map((fixture) => [fixture.name, fixture] as const),
	)("seals the %s fixture's header and claims", async (_, fixture) => {
		const key = await importRealtimePublicKey(primary);
		const envelope = await sealEnvelope(key, fixture.claims);
		const [header, enc] = envelope.split(".");
		expect(header).toBe(fixture.envelope.split(".")[0]);
		expect(fromBase64Url(enc ?? "")).toHaveLength(1120);
		expect((await openEnvelope(envelope, primary)).plaintext).toBe(
			(await openEnvelope(fixture.envelope, primary)).plaintext,
		);
	});

	it("builds the same claims and header as the fixture generator", async () => {
		const fixture = fixtureByName("password");
		const key = await importRealtimePublicKey(primary);
		const issue = createEnvelopeIssuer({
			login: async () => ({
				user: "neondb_owner",
				credential: "fixture-password-correct-horse",
			}),
			database: "neondb",
			clock: () => fixtures.now * 1_000,
		});

		const sealed = await issue(
			{
				sql: "select id, body from messages where channel_id = $1",
				parameters: [{ typeOid: 23, value: "7" }],
			},
			"raw_sql",
			key,
		);

		expect(sealed.queryFingerprint).toBe(fixture.claims.query_fingerprint);
		expect(sealed.expiresAt).toBe(fixture.claims.exp * 1_000);
		expect(sealed.capability.split(".")[0]).toBe(
			fixture.envelope.split(".")[0],
		);
		expect((await openEnvelope(sealed.capability, primary)).plaintext).toBe(
			JSON.stringify(fixture.claims),
		);
	});

	it("encapsulates afresh for every envelope", async () => {
		const key = await importRealtimePublicKey(primary);
		const claims = fixtureByName("password").claims;
		const first = (await sealEnvelope(key, claims)).split(".");
		const second = (await sealEnvelope(key, claims)).split(".");
		expect(first[0]).toBe(second[0]);
		expect(first[1]).not.toBe(second[1]);
		expect(first[3]).not.toBe(second[3]);
	});

	it("serializes the exact header and five-segment layout", async () => {
		const key = await importRealtimePublicKey(primary);
		const envelope = await sealEnvelope(
			key,
			fixtureByName("password").claims,
		);
		const [header, enc, empty3, ciphertext, empty5, extra] =
			envelope.split(".");
		expect(Buffer.from(header ?? "", "base64url").toString()).toBe(
			`{"alg":"HPKE-XWING-SHA256-A256GCM","kid":"${primary.kid}","v":3}`,
		);
		expect(fromBase64Url(enc ?? "")).toHaveLength(1120);
		expect(empty3).toBe("");
		expect(fromBase64Url(ciphertext ?? "").length).toBeGreaterThanOrEqual(
			17,
		);
		expect(empty5).toBe("");
		expect(extra).toBeUndefined();
		for (const segment of [header, enc, ciphertext]) {
			expect(segment).toMatch(/^[A-Za-z0-9_-]+$/);
		}
		const opened = await openEnvelope(envelope, primary);
		expect(JSON.parse(opened.plaintext)).toEqual(
			fixtureByName("password").claims,
		);
	});

	it("binds the header: the envelope does not open under another header", async () => {
		const key = await importRealtimePublicKey(primary);
		const envelope = await sealEnvelope(
			key,
			fixtureByName("password").claims,
		);
		const segments = envelope.split(".");
		segments[0] = toBase64Url(
			new TextEncoder().encode(
				`{"alg":"HPKE-XWING-SHA256-A256GCM","kid":"${primary.kid}","v":3} `,
			),
		);
		await expect(
			openEnvelope(segments.join("."), primary),
		).rejects.toThrow();
		expect(ENVELOPE_INFO).toBe("neon-realtime/envelope/v3");
	});

	it("refuses envelopes over the 256 KiB cap", async () => {
		const key = await importRealtimePublicKey(primary);
		const claims = {
			...fixtureByName("password").claims,
			sql: "x".repeat(200_000),
		};
		await expect(sealEnvelope(key, claims)).rejects.toThrow(
			"Live-query capability exceeds the size limit",
		);
	});
});

describe("Realtime envelope v3 suite selection", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	// Each test loads its own copy of the module, so the suite choice starts
	// afresh.
	const freshEnvelopeModule = async () => {
		vi.resetModules();
		return import("./envelope.js");
	};

	it("falls back to the JavaScript suite where Web Crypto lacks X-Wing", async () => {
		// What `hpke` sees on Node 22, which can't import an ML-KEM key.
		const importKey = vi
			.spyOn(globalThis.crypto.subtle, "importKey")
			.mockRejectedValue(
				new DOMException("unsupported", "NotSupportedError"),
			);
		const { sealEnvelope: seal } = await freshEnvelopeModule();
		const key = await importRealtimePublicKey(primary);
		const claims = fixtureByName("password").claims;

		const first = await seal(key, claims);
		const webCryptoTries = importKey.mock.calls.length;
		const second = await seal(key, claims);

		expect(webCryptoTries).toBeGreaterThan(0);
		// The fallback is kept: Web Crypto isn't tried again.
		expect(importKey).toHaveBeenCalledTimes(webCryptoTries);
		for (const envelope of [first, second]) {
			expect(
				JSON.parse((await openEnvelope(envelope, primary)).plaintext),
			).toEqual(claims);
		}
	});

	it("falls back where hpke can't build the Web Crypto suite", async () => {
		// hpke reads the global SubtleCrypto as it builds the KEM.
		vi.stubGlobal("SubtleCrypto", undefined);
		const { sealEnvelope: seal } = await freshEnvelopeModule();
		const key = await importRealtimePublicKey(primary);
		const claims = fixtureByName("password").claims;
		const envelope = await seal(key, claims);
		expect(
			JSON.parse((await openEnvelope(envelope, primary)).plaintext),
		).toEqual(claims);
	});

	it.each([
		["a DataError", new DOMException("refused", "DataError")],
		["a SyntaxError", new DOMException("refused", "SyntaxError")],
		// As from another realm's DOMException, which hpke can't recognize.
		["a plain Error", new Error("refused")],
	])("falls back where Web Crypto refuses a valid key with %s", async (_, refusal) => {
		vi.spyOn(globalThis.crypto.subtle, "importKey").mockRejectedValue(
			refusal,
		);
		const { sealEnvelope: seal } = await freshEnvelopeModule();
		const key = await importRealtimePublicKey(primary);
		const claims = fixtureByName("password").claims;
		const envelope = await seal(key, claims);
		expect(
			JSON.parse((await openEnvelope(envelope, primary)).plaintext),
		).toEqual(claims);
	});

	it("doesn't fall back when sealing itself fails", async () => {
		const { sealEnvelope: seal } = await freshEnvelopeModule();
		// The hpke the fresh module uses. The first key import and seal are the
		// Web Crypto suite's: the import succeeds, even on a runtime without
		// X-Wing there, and the seal fails. A fallback would seal for real.
		const { CipherSuite: Suite } = await import("hpke");
		vi.spyOn(Suite.prototype, "DeserializePublicKey").mockResolvedValueOnce(
			{
				algorithm: { name: "MLKEM768-X25519" },
				extractable: true,
				type: "public",
			},
		);
		const sealCall = vi
			.spyOn(Suite.prototype, "Seal")
			.mockRejectedValueOnce(new Error("seal failed"));
		const key = await importRealtimePublicKey(primary);
		await expect(
			seal(key, fixtureByName("password").claims),
		).rejects.toThrow("seal failed");
		expect(sealCall).toHaveBeenCalledOnce();
	});

	it.each([
		["hpke's", new NotSupportedError("unsupported")],
		[
			"another realm's",
			{ name: "NotSupportedError", message: "unsupported" },
		],
	])("falls back when sealing throws %s NotSupportedError", async (_, refusal) => {
		const { sealEnvelope: seal } = await freshEnvelopeModule();
		// As where Web Crypto imports ML-KEM and X25519 keys but can't
		// encapsulate. The fallback then seals for real.
		const { CipherSuite: Suite } = await import("hpke");
		vi.spyOn(Suite.prototype, "DeserializePublicKey").mockResolvedValueOnce(
			{
				algorithm: { name: "MLKEM768-X25519" },
				extractable: true,
				type: "public",
			},
		);
		const sealCall = vi
			.spyOn(Suite.prototype, "Seal")
			.mockRejectedValueOnce(refusal);
		const key = await importRealtimePublicKey(primary);
		const claims = fixtureByName("password").claims;
		const envelope = await seal(key, claims);
		expect(sealCall).toHaveBeenCalledTimes(2);
		expect(
			JSON.parse((await openEnvelope(envelope, primary)).plaintext),
		).toEqual(claims);
	});
});
