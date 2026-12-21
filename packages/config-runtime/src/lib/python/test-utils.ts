import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isPlatformError } from "@neon/config";
import { zipSync } from "fflate";
import { expect } from "vitest";

/**
 * Each entry's Unix mode, read from the ZIP's central directory: `undefined` for an entry
 * written without a Unix creator, which carries no mode. Reads the classic end record only,
 * so not an archive of 65,535 entries or more.
 */
export const unixModes = (zip: Uint8Array): Map<string, number | undefined> => {
	const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
	let end = zip.length - 22;
	while (view.getUint32(end, true) !== 0x06054b50) end -= 1;
	const entries = view.getUint16(end + 10, true);
	let offset = view.getUint32(end + 16, true);
	const modes = new Map<string, number | undefined>();
	for (let i = 0; i < entries; i += 1) {
		const unix = view.getUint8(offset + 5) === 3;
		const nameLength = view.getUint16(offset + 28, true);
		const extraLength = view.getUint16(offset + 30, true);
		const commentLength = view.getUint16(offset + 32, true);
		const external = view.getUint32(offset + 38, true);
		const name = new TextDecoder().decode(
			zip.subarray(offset + 46, offset + 46 + nameLength),
		);
		if (unix) {
			expect(external >>> 28, `${name} is a regular file`).toBe(8);
		}
		modes.set(name, unix ? (external >>> 16) & 0o7777 : undefined);
		offset += 46 + nameLength + extraLength + commentLength;
	}
	return modes;
};

/** Write files under `base`; a value of `null` makes a directory. */
export const writeTree = (
	base: string,
	files: Record<string, string | null>,
): void => {
	for (const [relative, contents] of Object.entries(files)) {
		const target = join(base, relative);
		if (contents === null) {
			mkdirSync(target, { recursive: true });
			continue;
		}
		mkdirSync(dirname(target), { recursive: true });
		writeFileSync(target, contents);
	}
};

/** The message of the `PlatformError` that `promise` must reject with. */
export const failure = async (promise: Promise<unknown>): Promise<string> => {
	const error = await promise.then(
		() => {
			throw new Error("expected a rejection");
		},
		(err: unknown) => err,
	);
	expect(isPlatformError(error)).toBe(true);
	return (error as Error).message;
};

/**
 * uv for the tests that run it: `NEON_TEST_UV`, else `uv` on PATH, as long as it can find a
 * Python 3.14 to work with. Undefined skips those tests, with {@link UV_SKIP_REASON}.
 */
export const findTestUv = (): string | undefined => {
	const uv = process.env.NEON_TEST_UV ?? "uv";
	const found = spawnSync(uv, ["python", "find", "3.14"], {
		encoding: "utf8",
	});
	return found.status === 0 ? uv : undefined;
};

export const UV_SKIP_REASON =
	"(skipped: needs uv and a Python 3.14 it can find; set NEON_TEST_UV or put uv on PATH)";

/**
 * An environment for running uv offline and hermetically: none of the developer's uv
 * settings, packages only from the wheels in `wheels`, and its own cache.
 */
export const offlineUvEnv = (
	wheels: string,
	cache: string,
): NodeJS.ProcessEnv => ({
	...process.env,
	UV_NO_CONFIG: "1",
	UV_OFFLINE: "1",
	UV_NO_INDEX: "1",
	UV_FIND_LINKS: wheels,
	UV_CACHE_DIR: cache,
	UV_PYTHON_DOWNLOADS: "never",
});

/** A wheel file in `dir`, built by hand: uv needs nothing else to install it. */
export const writeWheel = (
	dir: string,
	spec: {
		name: string;
		version: string;
		tag?: string;
		files?: Record<string, string>;
		entryPoints?: string;
	},
): void => {
	const tag = spec.tag ?? "py3-none-any";
	const stem = spec.name.replace(/-/g, "_");
	const info = `${stem}-${spec.version}.dist-info`;
	const files: Record<string, string> = {
		...(spec.files ?? { [`${stem}/__init__.py`]: "" }),
		[`${info}/METADATA`]: `Metadata-Version: 2.1\nName: ${spec.name}\nVersion: ${spec.version}\n`,
		[`${info}/WHEEL`]: `Wheel-Version: 1.0\nGenerator: neon-test\nRoot-Is-Purelib: ${tag.endsWith("-any")}\nTag: ${tag}\n`,
		...(spec.entryPoints
			? { [`${info}/entry_points.txt`]: spec.entryPoints }
			: {}),
	};
	files[`${info}/RECORD`] = `${[...Object.keys(files), `${info}/RECORD`]
		.map((path) => `${path},,`)
		.join("\n")}\n`;
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, `${stem}-${spec.version}-${tag}.whl`),
		zipSync(
			Object.fromEntries(
				Object.entries(files).map(([path, text]) => [
					path,
					new TextEncoder().encode(text),
				]),
			),
		),
	);
};

/**
 * A Python 3.14 for the tests that run the CLI's Python helper: `NEON_TEST_PYTHON`, else
 * `python3.14` on PATH, else the one uv (`NEON_TEST_UV` or PATH) finds. Undefined skips
 * those tests, with {@link PYTHON_SKIP_REASON}.
 */
export const findTestPython = (): string | undefined => {
	const uvFound = spawnSync(
		process.env.NEON_TEST_UV ?? "uv",
		["python", "find", "3.14"],
		{ encoding: "utf8" },
	);
	const candidates = [
		process.env.NEON_TEST_PYTHON,
		"python3.14",
		uvFound.status === 0 ? uvFound.stdout.trim() : undefined,
	].filter((candidate): candidate is string => Boolean(candidate));
	for (const candidate of candidates) {
		const version = spawnSync(
			candidate,
			["-I", "-c", "import sys; print('%d.%d' % sys.version_info[:2])"],
			{ encoding: "utf8" },
		);
		if (version.status === 0 && version.stdout.trim() === "3.14")
			return candidate;
	}
	return undefined;
};

export const PYTHON_SKIP_REASON =
	"(skipped: no Python 3.14; set NEON_TEST_PYTHON or NEON_TEST_UV, or put python3.14 or uv on PATH)";
