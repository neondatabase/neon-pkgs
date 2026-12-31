import {
	ErrorCode,
	type FunctionBundle,
	PlatformError,
	packagesToStage,
	type ResolvedFunctionConfig,
} from "@neon/config";
import type { Zippable } from "fflate";
import { assertZipWithinLimits, enforceLimits } from "./native-packages.js";

export const unixMode = Symbol("unixMode");
export type BundleFile = Uint8Array & { [unixMode]?: number };

export function zipFunctionFiles(
	fn: ResolvedFunctionConfig,
	entries: FunctionBundle,
): Promise<Uint8Array> {
	// Plain esbuild output has always been exempt from the archive limits.
	if (
		(fn.bundler === "esbuild" || fn.bundler === undefined) &&
		packagesToStage(fn.externalPackages ?? []).length === 0
	)
		return zipEntries(entries);
	return zipFunctionBundle(fn.slug, entries);
}

/** No size check: plain esbuild output without staged native files stays unlimited. */
export async function zipEntries(
	entries: Record<string, BundleFile>,
): Promise<Uint8Array> {
	const { zipSync } = await loadFflate();
	const files: Zippable = Object.create(null);
	for (const [name, data] of Object.entries(entries)) {
		const mode = data[unixMode];
		files[name] =
			mode === undefined
				? data
				: [data, { os: 3, attrs: ((0o100000 | mode) << 16) >>> 0 }];
	}
	return withZip64EntryCount(zipSync(files, { level: 6 }));
}

export async function zipFunctionBundle(
	slug: string,
	entries: FunctionBundle,
): Promise<Uint8Array> {
	enforceLimits(slug, entries);
	const zip = await zipEntries(entries);
	assertZipWithinLimits(slug, zip, entries);
	return zip;
}

const EOCD_SIGNATURE = 0x06054b50;
const EOCD_LENGTH = 22;
const CENTRAL_HEADER_SIGNATURE = 0x02014b50;
const CENTRAL_HEADER_LENGTH = 46;
const ZIP64_EOCD_SIGNATURE = 0x06064b50;
const ZIP64_EOCD_LENGTH = 56;
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50;
const ZIP64_LOCATOR_LENGTH = 20;
/**
 * The classic end-of-central-directory record's count field holds at most 0xFFFF, and that
 * value itself means "read the ZIP64 record", so ZIP64 starts at 65,535 entries, as Go's
 * `archive/zip` writes it.
 */
const ZIP64_ENTRY_COUNT = 0xffff;

/**
 * Give an archive of 65,535 entries or more the ZIP64 records it needs.
 *
 * fflate's `zipSync` never writes ZIP64. Its end-of-central-directory record counts
 * entries in 16 bits, so 65,536 files are recorded as 0, and readers that trust the
 * count extract nothing (fflate's own `unzipSync` among them). The Functions API
 * requires ZIP64 above 65,535 entries.
 *
 * This adds a ZIP64 end-of-central-directory record and its locator, and sets the
 * classic counts to 0xFFFF, which tells readers to use the ZIP64 record: what Info-ZIP
 * writes when only the entry count overflows. Sizes and offsets stay 32-bit, which
 * holds while an archive is under 4 GiB (the service refuses one over 256 MiB). An
 * archive of fewer entries is returned unchanged.
 */
export function withZip64EntryCount(zip: Uint8Array): Uint8Array {
	const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
	// fflate writes no archive comment, so the record is the last 22 bytes.
	const eocd = zip.byteLength - EOCD_LENGTH;
	if (eocd < 0 || view.getUint32(eocd, true) !== EOCD_SIGNATURE) {
		throw new Error("ZIP archive has no end-of-central-directory record.");
	}
	const centralSize = view.getUint32(eocd + 12, true);
	const centralOffset = view.getUint32(eocd + 16, true);
	if (centralOffset + centralSize !== eocd) {
		throw new Error(
			"ZIP archive's central directory does not end at its end record.",
		);
	}

	// Counted from the central directory itself: the record's own count has wrapped.
	let entries = 0;
	for (let at = centralOffset; at < eocd; entries++) {
		if (view.getUint32(at, true) !== CENTRAL_HEADER_SIGNATURE) {
			throw new Error("ZIP archive's central directory is malformed.");
		}
		at +=
			CENTRAL_HEADER_LENGTH +
			view.getUint16(at + 28, true) +
			view.getUint16(at + 30, true) +
			view.getUint16(at + 32, true);
	}
	if (entries < ZIP64_ENTRY_COUNT) return zip;

	const out = new Uint8Array(
		eocd + ZIP64_EOCD_LENGTH + ZIP64_LOCATOR_LENGTH + EOCD_LENGTH,
	);
	out.set(zip.subarray(0, eocd));
	const w = new DataView(out.buffer);

	const zip64Eocd = eocd;
	w.setUint32(zip64Eocd, ZIP64_EOCD_SIGNATURE, true);
	// The size of the rest of this record, after these 12 bytes.
	w.setBigUint64(zip64Eocd + 4, BigInt(ZIP64_EOCD_LENGTH - 12), true);
	w.setUint16(zip64Eocd + 12, 45, true); // made by: ZIP 4.5, the version ZIP64 needs
	w.setUint16(zip64Eocd + 14, 45, true); // needed to extract
	w.setUint32(zip64Eocd + 16, 0, true); // this disk
	w.setUint32(zip64Eocd + 20, 0, true); // the disk the central directory starts on
	w.setBigUint64(zip64Eocd + 24, BigInt(entries), true); // entries on this disk
	w.setBigUint64(zip64Eocd + 32, BigInt(entries), true); // entries in total
	w.setBigUint64(zip64Eocd + 40, BigInt(centralSize), true);
	w.setBigUint64(zip64Eocd + 48, BigInt(centralOffset), true);

	const locator = zip64Eocd + ZIP64_EOCD_LENGTH;
	w.setUint32(locator, ZIP64_LOCATOR_SIGNATURE, true);
	w.setUint32(locator + 4, 0, true); // the disk the ZIP64 record is on
	w.setBigUint64(locator + 8, BigInt(zip64Eocd), true);
	w.setUint32(locator + 16, 1, true); // disks in total

	const end = locator + ZIP64_LOCATOR_LENGTH;
	w.setUint32(end, EOCD_SIGNATURE, true);
	w.setUint16(end + 4, 0, true); // this disk
	w.setUint16(end + 6, 0, true); // the disk the central directory starts on
	w.setUint16(end + 8, ZIP64_ENTRY_COUNT, true); // in the ZIP64 record
	w.setUint16(end + 10, ZIP64_ENTRY_COUNT, true); // in the ZIP64 record
	w.setUint32(end + 12, centralSize, true);
	w.setUint32(end + 16, centralOffset, true);
	w.setUint16(end + 20, 0, true); // comment length
	return out;
}

async function loadFflate(): Promise<typeof import("fflate")> {
	try {
		return await import("fflate");
	} catch (cause) {
		throw new PlatformError(
			ErrorCode.InvalidConfig,
			[
				"Deploying Neon Functions requires `fflate`, which could not be loaded.",
				"It is a dependency of @neon/config-runtime — reinstall your dependencies (`pnpm install` / `npm install`).",
			].join(" "),
			{ cause },
		);
	}
}
