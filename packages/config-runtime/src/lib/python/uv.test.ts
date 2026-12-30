import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join, sep } from "node:path";
import { zipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { failure } from "./test-utils.js";
import {
	currentUvPlatform,
	defaultCacheDir,
	ensurePinnedUv,
	ensureUvPython,
	PINNED_UV_DOWNLOADS,
	PINNED_UV_VERSION,
	type UvDownload,
} from "./uv.js";

let root: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "neon-uv-"));
});
afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

/** A stand-in uv: a shell script that reports the pinned version. */
const FAKE_UV = `#!/bin/sh\necho "uv ${PINNED_UV_VERSION} (test)"\n`;

/** A wheel laid out like uv's, holding the stand-in binary, and its download entry. */
const fakeWheel = (
	binary = FAKE_UV,
	name = "uv",
): { bytes: Uint8Array; download: UvDownload } => {
	const encode = (text: string) => new TextEncoder().encode(text);
	const bytes = zipSync({
		[`uv-${PINNED_UV_VERSION}.data/scripts/${name}`]: encode(binary),
		[`uv-${PINNED_UV_VERSION}.data/scripts/uvx`]: encode("#!/bin/sh\n"),
		[`uv-${PINNED_UV_VERSION}.dist-info/METADATA`]: encode("Name: uv\n"),
	});
	return {
		bytes,
		download: {
			url: "https://files.example.test/uv.whl",
			sha256: createHash("sha256").update(bytes).digest("hex"),
			size: bytes.length,
		},
	};
};

/** A fetch that serves `bytes` and counts how often it is asked. */
const serving = (bytes: Uint8Array) => {
	const calls: string[] = [];
	const fetch = async (url: string) => {
		calls.push(url);
		return new Response(new Blob([new Uint8Array(bytes)]), { status: 200 });
	};
	return { calls, fetch };
};

const runs = (binary: string) =>
	spawnSync(binary, ["--version"], { encoding: "utf8" }).stdout.trim();

describe("the pinned uv", () => {
	test("pins one PyPI wheel per supported platform", () => {
		expect(Object.keys(PINNED_UV_DOWNLOADS).sort()).toEqual([
			"darwin-arm64",
			"darwin-x64",
			"linux-arm64",
			"linux-x64",
			"linux-x64-musl",
			"win32-arm64",
			"win32-x64",
		]);
		const tags: Record<string, RegExp> = {
			"darwin-arm64": /macosx_\d+_\d+_arm64\.whl$/,
			"darwin-x64": /macosx_\d+_\d+_x86_64\.whl$/,
			"linux-arm64":
				/manylinux_2_17_aarch64\..*musllinux_1_1_aarch64\.whl$/,
			"linux-x64": /manylinux_2_17_x86_64\.manylinux2014_x86_64\.whl$/,
			"linux-x64-musl": /musllinux_1_1_x86_64\.whl$/,
			"win32-arm64": /-win_arm64\.whl$/,
			"win32-x64": /-win_amd64\.whl$/,
		};
		for (const [platform, download] of Object.entries(
			PINNED_UV_DOWNLOADS,
		)) {
			const url = new URL(download.url);
			expect(url.protocol).toBe("https:");
			expect(url.hostname).toBe("files.pythonhosted.org");
			const file = url.pathname.split("/").at(-1) ?? "";
			expect(file.startsWith(`uv-${PINNED_UV_VERSION}-py3-none-`)).toBe(
				true,
			);
			expect(file).toMatch(tags[platform] ?? /^$/);
			expect(download.sha256).toMatch(/^[0-9a-f]{64}$/);
			expect(download.size).toBeGreaterThan(1_000_000);
		}
	});

	test("knows this machine when it's one of them", () => {
		const platform = currentUvPlatform();
		if (process.platform === "linux" && process.arch === "arm64") {
			expect(platform).toBe("linux-arm64");
		}
		if (process.platform === "darwin") expect(platform).toMatch(/^darwin-/);
		if (process.platform === "win32") expect(platform).toMatch(/^win32-/);
	});
});

describe("platforms", () => {
	test.each([
		["darwin", "arm64", "darwin-arm64"],
		["darwin", "x64", "darwin-x64"],
		["linux", "arm64", "linux-arm64"],
		["win32", "x64", "win32-x64"],
		["win32", "arm64", "win32-arm64"],
		["win32", "ia32", undefined],
		["freebsd", "x64", undefined],
	] as const)("%s on %s is %s", (platform, arch, expected) => {
		expect(currentUvPlatform(platform, arch)).toBe(expected);
	});

	test("caches under LOCALAPPDATA on Windows, and under XDG_CACHE_HOME on Linux", () => {
		expect(
			defaultCacheDir("win32", { LOCALAPPDATA: join(root, "Local") }),
		).toBe(join(root, "Local", "neon", "cache"));
		expect(defaultCacheDir("win32", {})).toBe(
			join(homedir(), "AppData", "Local", "neon", "cache"),
		);
		expect(
			defaultCacheDir("linux", { XDG_CACHE_HOME: join(root, "xdg") }),
		).toBe(join(root, "xdg", "neon"));
	});

	test("on Windows, unpacks uv.exe from the wheel and caches it under that name", async () => {
		const { bytes, download } = fakeWheel("MZ stand-in", "uv.exe");
		const { fetch } = serving(bytes);
		const uv = await ensurePinnedUv({
			cacheDir: join(root, "cache"),
			platform: "win32-x64",
			downloads: { "win32-x64": download },
			fetch,
		});
		expect(uv).toBe(
			join(root, "cache", "uv", PINNED_UV_VERSION, "win32-x64", "uv.exe"),
		);
		expect(readFileSync(uv, "utf8")).toBe("MZ stand-in");
	});
});

describe("ensurePinnedUv", () => {
	const options = (
		download: UvDownload,
		fetch: (url: string) => Promise<Response>,
	) => ({
		cacheDir: join(root, "cache"),
		platform: "linux-arm64" as const,
		downloads: { "linux-arm64": download },
		fetch,
	});

	test("downloads once, then reuses the cached binary", async () => {
		const { bytes, download } = fakeWheel();
		const { calls, fetch } = serving(bytes);
		const first = await ensurePinnedUv(options(download, fetch));
		expect(first).toBe(
			join(root, "cache/uv", PINNED_UV_VERSION, "linux-arm64/uv"),
		);
		expect(runs(first)).toBe(`uv ${PINNED_UV_VERSION} (test)`);
		const second = await ensurePinnedUv(options(download, fetch));
		expect(second).toBe(first);
		expect(calls).toEqual([download.url]);
		// Only the binary and its recorded hash are kept.
		expect(
			readdirSync(
				join(root, "cache/uv", PINNED_UV_VERSION, "linux-arm64"),
			).sort(),
		).toEqual(["uv", "uv.sha256"]);
	});

	test("works offline once the cache is warm", async () => {
		const { bytes, download } = fakeWheel();
		await ensurePinnedUv(options(download, serving(bytes).fetch));
		const offline = async (): Promise<Response> => {
			throw new TypeError(
				"fetch failed: getaddrinfo ENOTFOUND files.pythonhosted.org",
			);
		};
		await expect(
			ensurePinnedUv(options(download, offline)),
		).resolves.toMatch(/uv$/);
	});

	test("refuses a download that doesn't match its checksum, and caches nothing", async () => {
		const { download } = fakeWheel();
		const tampered = fakeWheel("#!/bin/sh\necho evil\n").bytes;
		const message = await failure(
			ensurePinnedUv(
				options(
					{ ...download, size: tampered.length },
					serving(tampered).fetch,
				),
			),
		);
		expect(message).toContain(
			"doesn't match its pinned checksum, so it wasn't used",
		);
		expect(message).toContain(`Expected sha256 ${download.sha256}`);
		expect(
			existsSync(
				join(root, "cache/uv", PINNED_UV_VERSION, "linux-arm64/uv"),
			),
		).toBe(false);
	});

	test("refuses a download of the wrong size", async () => {
		const { bytes, download } = fakeWheel();
		const message = await failure(
			ensurePinnedUv(
				options(
					{ ...download, size: download.size + 1 },
					serving(bytes).fetch,
				),
			),
		);
		expect(message).toContain("doesn't match its pinned checksum");
	});

	test("replaces a cached binary that no longer matches what was unpacked", async () => {
		const { bytes, download } = fakeWheel();
		const { calls, fetch } = serving(bytes);
		const binary = await ensurePinnedUv(options(download, fetch));
		writeFileSync(binary, "#!/bin/sh\necho changed\n");
		await ensurePinnedUv(options(download, fetch));
		expect(calls).toHaveLength(2);
		expect(runs(binary)).toBe(`uv ${PINNED_UV_VERSION} (test)`);
	});

	test("a failed download says how to supply uv instead", async () => {
		const { download } = fakeWheel();
		const notFound = async () =>
			new Response("no", { status: 404, statusText: "Not Found" });
		const message = await failure(
			ensurePinnedUv(options(download, notFound)),
		);
		expect(message).toContain(`Couldn't download uv ${PINNED_UV_VERSION}`);
		expect(message).toContain("HTTP 404 Not Found");
		expect(message).toContain("set NEON_UV");
	});

	test("a failure on every address names the first one's error", async () => {
		const { download } = fakeWheel();
		// What Node's fetch throws when both IPv4 and IPv6 connections are refused.
		const refused = async (): Promise<Response> => {
			throw new TypeError("fetch failed", {
				cause: Object.assign(
					new AggregateError(
						[
							Object.assign(
								new Error("connect ECONNREFUSED 1.2.3.4:443"),
								{ code: "ECONNREFUSED" },
							),
						],
						"",
					),
					{ code: "ECONNREFUSED" },
				),
			});
		};
		const message = await failure(
			ensurePinnedUv(options(download, refused)),
		);
		expect(message).toContain(
			`${download.url}: the connection failed: connect ECONNREFUSED 1.2.3.4:443\n`,
		);
	});

	test("a connection failure names its socket error and leaves no network cause behind", async () => {
		const { download } = fakeWheel();
		// What Node's fetch throws when a firewall resets the connection.
		const reset = async (): Promise<Response> => {
			throw new TypeError("fetch failed", {
				cause: Object.assign(new Error("read ECONNRESET"), {
					code: "ECONNRESET",
				}),
			});
		};
		const error = await ensurePinnedUv(options(download, reset)).then(
			() => undefined,
			(e: unknown) => e,
		);
		expect(error).toBeInstanceOf(Error);
		const message = (error as Error).message;
		expect(message).toContain(
			`Couldn't download uv ${PINNED_UV_VERSION} from ${download.url}: the connection failed: read ECONNRESET`,
		);
		expect(message).toContain("set NEON_UV");
		// The CLI prints "Could not reach the Neon API" in place of any error that has a
		// socket failure in its cause chain or says "fetch failed" (isNetworkError in
		// packages/cli/src/errors.ts), which would hide this message.
		expect((error as Error).cause).toBeUndefined();
		expect(message).not.toMatch(
			/fetch failed|failed to fetch|network error/i,
		);
	});

	test("a machine without a pinned wheel gets an error naming the ones there are", async () => {
		const message = await failure(
			ensurePinnedUv({
				cacheDir: join(root, "cache"),
				platform: "linux-arm64",
				downloads: {},
			}),
		);
		expect(message).toContain(
			"downloads for macOS, Linux and Windows on x64 and arm64",
		);
		expect(message).toContain("set NEON_UV");
	});

	describe("an override", () => {
		const script = (version: string) => {
			const path = join(root, `uv-${version}`);
			writeFileSync(
				path,
				`#!/bin/sh\necho "uv ${version} (abc 2026-11-17)"\n`,
			);
			chmodSync(path, 0o755);
			return path;
		};

		test("is used when it's the pinned version, without downloading", async () => {
			const path = script(PINNED_UV_VERSION);
			const { calls, fetch } = serving(new Uint8Array());
			await expect(
				ensurePinnedUv({ override: path, fetch }),
			).resolves.toBe(path);
			expect(calls).toEqual([]);
		});

		test("a relative path is made absolute, since uv later runs from other directories", async () => {
			const path = script(PINNED_UV_VERSION);
			const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
			try {
				await expect(
					ensurePinnedUv({ override: `.${sep}${basename(path)}` }),
				).resolves.toBe(path);
			} finally {
				cwd.mockRestore();
			}
		});

		test("is refused when it's another version", async () => {
			const message = await failure(
				ensurePinnedUv({ override: script("0.12.17") }),
			);
			expect(message).toContain("which is uv 0.12.17");
			expect(message).toContain(`needs uv ${PINNED_UV_VERSION} exactly`);
		});

		test("is refused when it can't be run", async () => {
			const message = await failure(
				ensurePinnedUv({ override: join(root, "missing") }),
			);
			expect(message).toContain("couldn't be run");
		});
	});
});

/**
 * These use a real uv (`NEON_TEST_UV`) and reach the network: Python from uv's download
 * source, and uv itself from PyPI's file host. They only run when asked for.
 */
const realUv = process.env.NEON_TEST_UV;
describe.skipIf(realUv === undefined)(
	`ensureUvPython ${realUv ? "" : "(skipped: set NEON_TEST_UV to a uv binary to run it)"}`,
	() => {
		test("installs Python 3.14 into the cache without touching the user's bin directory", async () => {
			const bin = join(root, "bin");
			mkdirSync(bin);
			const env = {
				...process.env,
				XDG_BIN_HOME: bin,
				UV_PYTHON_BIN_DIR: bin,
			};
			const python = await ensureUvPython({
				uv: realUv ?? "uv",
				cacheDir: join(root, "cache"),
				env,
			});
			expect(python.startsWith(join(root, "cache/python"))).toBe(true);
			const version = spawnSync(
				python,
				[
					"-I",
					"-c",
					"import sys; print('%d.%d' % sys.version_info[:2])",
				],
				{
					encoding: "utf8",
				},
			);
			expect(version.stdout.trim()).toBe("3.14");
			expect(readdirSync(bin)).toEqual([]);
			// A second call finds it without installing.
			await expect(
				ensureUvPython({
					uv: realUv ?? "uv",
					cacheDir: join(root, "cache"),
					env: { ...env, UV_OFFLINE: "1" },
				}),
			).resolves.toBe(python);
		}, 300_000);
	},
);

describe.skipIf(
	process.env.NEON_TEST_PYPI_DOWNLOAD !== "1" ||
		currentUvPlatform() === undefined,
)("the real download (set NEON_TEST_PYPI_DOWNLOAD=1 to run it)", () => {
	test("fetches and unpacks the pinned uv for this machine", async () => {
		const uv = await ensurePinnedUv({ cacheDir: join(root, "cache") });
		expect(runs(uv)).toMatch(
			new RegExp(`^uv ${PINNED_UV_VERSION.replace(/\./g, "\\.")} `),
		);
	}, 300_000);
});
