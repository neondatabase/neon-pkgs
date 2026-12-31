import { unzipSync, zipSync } from "fflate";
import { afterEach, describe, expect, test, vi } from "vitest";
import { unixMode, withZip64EntryCount, zipEntries } from "./function-zip.js";
import { unixModes } from "./python/test-utils.js";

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
	afterEach(() => {
		vi.useRealTimers();
	});

	test("leaves an archive of fewer than 65,535 entries as fflate writes it", async () => {
		// fflate stamps each entry with the time, at 2-second resolution.
		vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 0, 1) });
		const entries = manyEntries(3);
		expect(await zipEntries(entries)).toEqual(
			zipSync(entries, { level: 6 }),
		);
	});

	test("writes a recorded mode as a Unix regular file, and leaves an unrecorded entry without one", async () => {
		const text = (value: string) => new TextEncoder().encode(value);
		const tool = text("#!/bin/sh\n");
		Object.defineProperty(tool, unixMode, { value: 0o755 });
		const data = text("plain");
		Object.defineProperty(data, unixMode, { value: 0o644 });
		const zip = await zipEntries({
			"index.mjs": text("export {};"),
			"bin/tool": tool,
			"data.txt": data,
		});
		expect(unixModes(zip)).toEqual(
			new Map([
				["index.mjs", undefined],
				["bin/tool", 0o755],
				["data.txt", 0o644],
			]),
		);
		expect(Object.keys(unzipSync(zip)).sort()).toEqual([
			"bin/tool",
			"data.txt",
			"index.mjs",
		]);
	});

	test("writes ZIP64 records for more than 65,535 entries, so every entry is read back", {
		// Under coverage, 65k deflates and inflates can exceed Vitest's 5s default in CI.
		timeout: 30_000,
	}, async () => {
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

	test("starts ZIP64 at exactly 65,535 entries, whose classic count would read as ZIP64's marker", {
		timeout: 30_000,
	}, () => {
		const below = zipSync(manyEntries(65_534), { level: 0 });
		expect(withZip64EntryCount(below)).toBe(below);

		const zip = withZip64EntryCount(
			zipSync(manyEntries(65_535), { level: 0 }),
		);
		const { view, at } = endRecord(zip);
		expect(view.getUint32(at - 20, true)).toBe(0x07064b50);
		expect(Object.keys(unzipSync(zip))).toHaveLength(65_535);
	});
});
