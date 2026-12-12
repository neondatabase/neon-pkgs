import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import Ajv2020 from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";

import legacyV3 from "../../../schema/legacy/realtime-protocol-v3.schema.json";
import {
	decodeServerFrame,
	decodeServerMessage,
	encodeClientMessage,
} from "./codec.js";
import type { ClientMessage } from "./messages.js";
import fixtures from "./schema/on-demand.fixtures.json";

// Feed untrusted input to the runtime validator, including intentionally invalid
// commands whose values cannot be constructed through the public wire types.
const encode = (message: unknown) =>
	encodeClientMessage(message as ClientMessage);

describe("finite subset wire contract", () => {
	it.each(fixtures.validClient)("encodes $type", (message) => {
		expect(JSON.parse(encode(message))).toEqual(message);
	});

	it.each(fixtures.validServer)("decodes $type", (message) => {
		expect(decodeServerMessage(JSON.stringify(message))).toEqual(message);
	});

	it.each(
		fixtures.invalidClient,
	)("rejects malformed client command %#", (message) => {
		expect(() => encode(message)).toThrow();
	});

	it.each(
		fixtures.invalidServer,
	)("rejects malformed server response %#", (message) => {
		expect(() => decodeServerMessage(JSON.stringify(message))).toThrow();
	});

	it("preserves original SQL row order independently of row identities", () => {
		const original = fixtures.validServer.find(
			(message) => message.type === "subset_batch",
		);
		const decoded = decodeServerMessage(JSON.stringify(original));
		if (decoded.type !== "subset_batch")
			throw new Error("expected subset batch");
		expect(decoded.rows.map((row) => row.values[0])).toEqual([
			"first",
			"last",
		]);
		expect(decoded.rows.map((row) => row.row_key)).toEqual([
			"b".repeat(64),
			"a".repeat(64),
		]);
		expect(Object.isFrozen(decoded.rows)).toBe(true);
	});

	it("validates and parses a subset's MVCC evidence before staging it", () => {
		const message = fixtures.validServer.find(
			(value) => value.type === "subset_start",
		);
		const frame = decodeServerFrame(JSON.stringify(message));
		expect(frame.mvcc).toMatchObject({ xmin: 7n, xmax: 10n });
		expect(() =>
			decodeServerFrame(
				JSON.stringify({
					...message,
					mvcc: { xmin: "11", xmax: "10", xip: [] },
				}),
			),
		).toThrow();
	});

	it("bounds subset authorization by UTF-8 bytes", () => {
		expect(() =>
			encode({
				type: "read_subset",
				live_id: "9",
				epoch: "1",
				subset_id: "1",
				authorization: "界".repeat(100_000),
			}),
		).toThrow(/authorization exceeds its UTF-8 byte limit/);
	});

	it("keeps the frozen v3 bytes and rejects v4 extensions under v3", () => {
		const bytes = readFileSync(
			new URL(
				"../../../schema/legacy/realtime-protocol-v3.schema.json",
				import.meta.url,
			),
		);
		expect(createHash("sha256").update(bytes).digest("hex")).toBe(
			"4071bbcb507eaf13d0efc37adef7658c50516dce063d227d4ec539c9184cfb84",
		);
		const validate = new Ajv2020({
			discriminator: true,
			strict: true,
		}).compile(legacyV3);
		expect(
			validate({
				type: "subscribe",
				request_id: "1",
				authorization: "parent-token",
			}),
		).toBe(true);
		for (const message of [
			...fixtures.validClient,
			...fixtures.validServer,
		]) {
			expect(validate(message), JSON.stringify(message)).toBe(false);
		}
	});
});
