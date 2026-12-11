import { unzipSync, zipSync } from "fflate";
import { describe, expect, test } from "vitest";
import { zipEntries } from "./function-zip.js";

const manyEntries = (count: number): Record<string, Uint8Array> => {
	// One shared buffer: the entry count is what is under test, not the bytes.
	const data = new TextEncoder().encode("export {};");
	const entries: Record<string, Uint8Array> = {};
	for (let i = 0; i < count; i++) entries[`chunk-${i}.mjs`] = data;
	return entries;
};

const endRecord = (zip: Uint8Array) => {
	const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
	const at = zip.byteLength - 22;
	expect(view.getUint32(at, true)).toBe(0x06054b50);
	return { view, at };
};

describe("zipEntries", () => {
	test("leaves an archive of 65,535 entries or fewer as fflate writes it", async () => {
		const entries = manyEntries(3);
		expect(await zipEntries(entries)).toEqual(
			zipSync(entries, { level: 6 }),
		);
	});

	test("writes ZIP64 records for more than 65,535 entries, so every entry is read back", async () => {
		const count = 65_536 + 7;
		const zip = await zipEntries(manyEntries(count));

		// Without ZIP64 the 16-bit count wraps to 7, and a reader extracts 7 files.
		expect(Object.keys(unzipSync(zip))).toHaveLength(count);

		const { view, at } = endRecord(zip);
		expect(view.getUint16(at + 8, true)).toBe(0xffff);
		expect(view.getUint16(at + 10, true)).toBe(0xffff);
		const locator = at - 20;
		expect(view.getUint32(locator, true)).toBe(0x07064b50);
		const zip64 = Number(view.getBigUint64(locator + 8, true));
		expect(view.getUint32(zip64, true)).toBe(0x06064b50);
		expect(view.getBigUint64(zip64 + 24, true)).toBe(BigInt(count));
		expect(view.getBigUint64(zip64 + 32, true)).toBe(BigInt(count));
		// The central directory it points at is the one the classic record points at.
		expect(view.getBigUint64(zip64 + 48, true)).toBe(
			BigInt(view.getUint32(at + 16, true)),
		);
	});
});
