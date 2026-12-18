import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import Ajv2020 from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import capabilitySchema from "../../../schema/realtime-query-capability.schema.json";
import subsetSchema from "../../../schema/realtime-subset-capability.schema.json";
import { defined } from "../../defined.test-helpers.js";
import type { PreparedLiveQuery } from "../adapter.js";
import {
	asBufferSource,
	concatBytes,
	encodeBase64Url,
	utf8,
} from "./crypto.js";
import {
	createCapabilityIssuer,
	createSubsetCapabilityIssuer,
} from "./issuer.js";
import { parseRealtimeSecret } from "./secret.js";

const KEY = Uint8Array.from({ length: 32 }, (_, index) => index);
const SECRET = encodeSecret(KEY);
const QUERY: PreparedLiveQuery = {
	sql: "select id, body from messages where channel_id = $1",
	parameters: [{ typeOid: 23, value: "7" }],
};
const validateCapability = capabilityValidator();

describe("Realtime v2 capability issuer", () => {
	it("extracts the encryption key from one opaque secret", () => {
		const parsed = parseRealtimeSecret(SECRET);
		expect(parsed).toEqual({ key: KEY });
	});

	it("emits interoperable dir/A256GCM Compact JWE claims", async () => {
		const sealedQuery = await createCapabilityIssuer(
			parseRealtimeSecret(SECRET),
			"app",
			"full",
			() => 1_700_000_000_123,
		)(QUERY, "drizzle");

		const { header, claims } = await decrypt(sealedQuery.capability, KEY);
		expect(
			validateCapability({ protected: header, claims }),
			JSON.stringify(validateCapability.errors),
		).toBe(true);
		expect(header).toEqual({
			alg: "dir",
			enc: "A256GCM",
			v: 2,
		});
		expect(claims).toMatchObject({
			v: 2,
			aud: "realtime-proxy",
			database: "app",
			error_details: "full",
			issuer: {
				sdk: "javascript",
				release_line: "0.2",
				query_source: "drizzle",
			},
			query_fingerprint: sealedQuery.queryFingerprint,
			sql: QUERY.sql,
			parameters: [{ type_oid: 23, value: "Nw==" }],
			iat: 1_700_000_000,
			exp: 1_700_000_060,
		});
		expect(claims).not.toHaveProperty("branch");
		expect(sealedQuery.expiresAt).toBe(1_700_000_060_000);
		expect(sealedQuery.issuedAt).toBe(1_700_000_000_000);
	});

	it("defaults to safe error details", async () => {
		const sealedQuery = await createCapabilityIssuer(
			parseRealtimeSecret(SECRET),
			"app",
		)(QUERY);

		const { claims } = await decrypt(sealedQuery.capability, KEY);
		expect(claims).toMatchObject({
			error_details: "safe",
			issuer: {
				sdk: "javascript",
				release_line: "0.2",
				query_source: "custom",
			},
		});
	});

	it("uses a fresh 96-bit IV without changing the query fingerprint", async () => {
		const issue = createCapabilityIssuer(
			parseRealtimeSecret(SECRET),
			"app",
		);
		const first = await issue(QUERY);
		const second = await issue(QUERY);
		expect(first.capability.split(".")[2]).not.toBe(
			second.capability.split(".")[2],
		);
		expect(first.queryFingerprint).toBe(second.queryFingerprint);
	});

	it("includes parameter OID hints in the query fingerprint", async () => {
		const issue = createCapabilityIssuer(
			parseRealtimeSecret(SECRET),
			"app",
		);
		const int4 = await issue(QUERY);
		const int8 = await issue({
			...QUERY,
			parameters: [{ typeOid: 20, value: "7" }],
		});

		expect(int4.queryFingerprint).not.toBe(int8.queryFingerprint);
	});

	it("keeps generated capability types synchronized with the schema", () => {
		const generator = fileURLToPath(
			new URL(
				"../../../scripts/generate-capability-types.mjs",
				import.meta.url,
			),
		);
		expect(() =>
			execFileSync(process.execPath, [generator, "--check"]),
		).not.toThrow();
	});

	it.each([
		"",
		"old-raw-key",
		"nrt_live_1",
		`nrt_live_1${encodeBase64Url(KEY)}=`,
		`nrt_live_1${encodeBase64Url(KEY.subarray(1))}`,
	])("rejects malformed opaque secrets", (secret) =>
		expect(() => parseRealtimeSecret(secret)).toThrow(
			"Invalid Realtime secret",
		));
});

describe("sealed subset grants", () => {
	const subset: PreparedLiveQuery = {
		sql: "SELECT * FROM __parent WHERE id > $1 ORDER BY id LIMIT $2",
		parameters: [
			{ typeOid: 23, value: "42" },
			{ typeOid: 23, value: "50" },
		],
	};

	it("binds exact parent SQL and typed parameters separately from the subset", async () => {
		const secret = parseRealtimeSecret(SECRET);
		const issue = createSubsetCapabilityIssuer(
			secret,
			"app",
			"full",
			() => 1_700_000_000_123,
		);
		const grant = await issue(QUERY, subset, "drizzle");
		const parent = await createCapabilityIssuer(secret, "app")(QUERY);
		const { header, claims } = await decrypt(grant.capability, KEY);
		const validate = capabilityValidator(subsetSchema);
		expect(
			validate({ protected: header, claims }),
			JSON.stringify(validate.errors),
		).toBe(true);
		expect(grant.parentQueryFingerprint).toBe(parent.queryFingerprint);
		expect(grant.expiresAt).toBe(1_700_000_060_000);
		expect(claims).toMatchObject({
			purpose: "read_subset",
			database: "app",
			error_details: "full",
			parent: {
				query_fingerprint: parent.queryFingerprint,
				sql: QUERY.sql,
				parameters: [{ type_oid: 23, value: "Nw==" }],
			},
			sql: subset.sql,
			parameters: [
				{ type_oid: 23, value: "NDI=" },
				{ type_oid: 23, value: "NTA=" },
			],
		});
		// Existing parent-token readers reject the subset's distinct claims.
		expect(validateCapability({ protected: header, claims })).toBe(false);
		expect(JSON.parse(JSON.stringify(grant))).toEqual(grant);
	});

	it("uses fresh encryption and keeps parent identity across distinct reads", async () => {
		const issue = createSubsetCapabilityIssuer(
			parseRealtimeSecret(SECRET),
			"app",
		);
		const first = await issue(QUERY, subset);
		const second = await issue(QUERY, {
			sql: "SELECT * FROM __parent LIMIT 0",
			parameters: [],
		});
		expect(first.parentQueryFingerprint).toBe(
			second.parentQueryFingerprint,
		);
		expect(first.capability).not.toBe(second.capability);
		const differentTenant = await issue(
			{ ...QUERY, parameters: [{ typeOid: 23, value: "8" }] },
			subset,
		);
		expect(first.parentQueryFingerprint).not.toBe(
			differentTenant.parentQueryFingerprint,
		);
	});

	it("rejects grants whose encrypted payload exceeds the token budget", async () => {
		const issue = createSubsetCapabilityIssuer(
			parseRealtimeSecret(SECRET),
			"app",
		);
		await expect(
			issue(QUERY, { sql: "x".repeat(256 * 1024), parameters: [] }),
		).rejects.toThrow("size limit");
	});

	it("requires a purpose and complete exact parent binding", async () => {
		const grant = await createSubsetCapabilityIssuer(
			parseRealtimeSecret(SECRET),
			"app",
		)(QUERY, subset);
		const { header, claims } = await decrypt(grant.capability, KEY);
		const validate = capabilityValidator(subsetSchema);
		for (const field of ["purpose", "parent"]) {
			const changed = { ...claims };
			delete changed[field];
			expect(validate({ protected: header, claims: changed })).toBe(
				false,
			);
		}
		expect(
			validate({
				protected: header,
				claims: { ...claims, purpose: "subscribe" },
			}),
		).toBe(false);
		for (const field of ["sql", "parameters", "query_fingerprint"]) {
			const parent = { ...claims.parent };
			delete parent[field];
			expect(
				validate({ protected: header, claims: { ...claims, parent } }),
			).toBe(false);
		}
	});
});

async function decrypt(token: string, rawKey: Uint8Array) {
	const [
		encodedHeader,
		encryptedKey,
		encodedIv,
		encodedCiphertext,
		encodedTag,
	] = token.split(".");
	expect(encryptedKey).toBe("");
	const header = defined(encodedHeader);
	const iv = defined(encodedIv);
	const ciphertext = defined(encodedCiphertext);
	const tag = defined(encodedTag);
	const key = await crypto.subtle.importKey(
		"raw",
		asBufferSource(rawKey),
		"AES-GCM",
		false,
		["decrypt"],
	);
	const plaintext = await crypto.subtle.decrypt(
		{
			name: "AES-GCM",
			iv: asBufferSource(base64UrlDecode(iv)),
			additionalData: asBufferSource(utf8(header)),
			tagLength: 128,
		},
		key,
		asBufferSource(
			concatBytes(base64UrlDecode(ciphertext), base64UrlDecode(tag)),
		),
	);
	return {
		header: JSON.parse(new TextDecoder().decode(base64UrlDecode(header))),
		claims: JSON.parse(new TextDecoder().decode(plaintext)),
	};
}

function encodeSecret(key: Uint8Array): string {
	return `nrt_live_1${encodeBase64Url(key)}`;
}

function base64UrlDecode(value: string): Uint8Array {
	const standard = value.replace(/-/g, "+").replace(/_/g, "/");
	const binary = atob(standard + "=".repeat((4 - (standard.length % 4)) % 4));
	return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function capabilityValidator(schema: object = capabilitySchema) {
	const ajv = new Ajv2020({ strict: true, validateFormats: false });
	for (const keyword of [
		"x-maximum",
		"x-jweCompact",
		"x-maxUtf8Bytes",
		"x-decodedMaxBytes",
		"x-invariants",
	]) {
		ajv.addKeyword(keyword);
	}
	return ajv.compile(schema);
}
