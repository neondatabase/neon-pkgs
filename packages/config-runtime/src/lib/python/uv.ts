import { createHash } from "node:crypto";
import {
	chmod,
	mkdir,
	readFile,
	rename,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { ErrorCode, PlatformError } from "@neon/config";
import { runCommand } from "./run-command.js";

/**
 * The one uv version the CLI packages Python functions with. Every machine runs exactly this
 * one, so the developer's own uv version can't change what gets deployed, and the CLI can
 * rely on its flags.
 */
export const PINNED_UV_VERSION = "0.13.9";

export type UvDownload = {
	/** The official wheel on PyPI's file host. PyPI never lets a file be replaced. */
	url: string;
	sha256: string;
	size: number;
};

/** The machines the CLI can package Python functions on. */
export type UvPlatform =
	| "darwin-arm64"
	| "darwin-x64"
	| "linux-arm64"
	| "linux-x64"
	| "linux-x64-musl"
	| "win32-arm64"
	| "win32-x64";

/**
 * The pinned uv's wheel for each platform. On Linux arm64 one wheel serves both glibc and
 * musl: its binary is statically linked. To move to another uv version, take each file's URL
 * and sha256 from https://pypi.org/pypi/uv/<version>/json.
 */
export const PINNED_UV_DOWNLOADS: Readonly<Record<UvPlatform, UvDownload>> = {
	"darwin-arm64": {
		url: "https://files.pythonhosted.org/packages/f3/a7/a8d7b074798c7fb3b26b37584b8fe2e29df2ccdc24ce7902caab2a53edbf/uv-0.13.9-py3-none-macosx_11_0_arm64.whl",
		sha256: "66c512266d633bef48384a1f53003f41f2a8e7b36fe6e7fbfd3e0fd52d96fa63",
		size: 14660755,
	},
	"darwin-x64": {
		url: "https://files.pythonhosted.org/packages/1e/db/08e9ef4879bd667e6d7b4705e594e5bd3e4585f10fc63cb16b9fa2fac63e/uv-0.13.9-py3-none-macosx_10_12_x86_64.whl",
		sha256: "c16ed11e013557536b3e60065f1b912f6407bd6518e041b961e23ef9e6b4fbf5",
		size: 17529974,
	},
	"linux-arm64": {
		url: "https://files.pythonhosted.org/packages/57/15/94b6cd62ac3ff6550288328e8035288875197cbc183f51554b266a69877b/uv-0.13.9-py3-none-manylinux_2_17_aarch64.manylinux2014_aarch64.musllinux_1_1_aarch64.whl",
		sha256: "5435c5ce14a56431208ca0996416d310f1598e8c2c8ba707688985a16bb82dbe",
		size: 18026789,
	},
	"linux-x64": {
		url: "https://files.pythonhosted.org/packages/3d/aa/26d64642d808de4a652579ef950d7cd2d37f080a8babf9c67c6b75fc4c3f/uv-0.13.9-py3-none-manylinux_2_17_x86_64.manylinux2014_x86_64.whl",
		sha256: "d7f459fe4fd247d830351c75686d3996ace3c6f3f728eb0e85a30b7ada0cef19",
		size: 17606939,
	},
	"linux-x64-musl": {
		url: "https://files.pythonhosted.org/packages/fe/fe/794884de0efd3ac77a427cab21aa72c0483e100c55a42cd5cbb02c141b84/uv-0.13.9-py3-none-musllinux_1_1_x86_64.whl",
		sha256: "2c45530751517d6c3bbc69a19473f6effe47cce047bede01ffd8af7ea7b36b25",
		size: 19295638,
	},
	"win32-arm64": {
		url: "https://files.pythonhosted.org/packages/da/d1/d97a5db1f27e077e4d6329223f6b3f719c02c97e4092043f13e628558d05/uv-0.13.9-py3-none-win_arm64.whl",
		sha256: "eeb92051c2123b9730c46b04cc843cfa4bc7d7b0aec56df431a2215ef4cb0273",
		size: 15841844,
	},
	"win32-x64": {
		url: "https://files.pythonhosted.org/packages/dd/ef/ceeabf3631117f7354787d9fb1ffe943899e59ed4b887a696ed547e47e76/uv-0.13.9-py3-none-win_amd64.whl",
		sha256: "6a44b2ed8111d2f60d2b92627c5dccda3f7ed7570b18ce115e569cd68c28246b",
		size: 15662317,
	},
};

/** The uv binary's file name, in the wheel's scripts and in the cache. */
const binaryName = (platform: UvPlatform): string =>
	platform.startsWith("win32-") ? "uv.exe" : "uv";

/**
 * The per-user cache directory: `~/Library/Caches/neon` on macOS, `%LOCALAPPDATA%\neon\cache`
 * on Windows, `$XDG_CACHE_HOME/neon` or `~/.cache/neon` elsewhere.
 */
export function defaultCacheDir(
	platform: NodeJS.Platform = process.platform,
	env: NodeJS.ProcessEnv = process.env,
): string {
	if (platform === "darwin") {
		return join(homedir(), "Library", "Caches", "neon");
	}
	if (platform === "win32") {
		const local = env.LOCALAPPDATA;
		return join(
			local !== undefined && local !== ""
				? local
				: join(homedir(), "AppData", "Local"),
			"neon",
			"cache",
		);
	}
	const xdg = env.XDG_CACHE_HOME;
	return join(
		xdg !== undefined && xdg !== "" ? xdg : join(homedir(), ".cache"),
		"neon",
	);
}

/** This machine's platform, or `undefined` when the CLI has no uv for it. */
export function currentUvPlatform(
	platform: NodeJS.Platform = process.platform,
	arch: string = process.arch,
): UvPlatform | undefined {
	if (platform === "darwin" && (arch === "arm64" || arch === "x64")) {
		return `darwin-${arch}`;
	}
	if (platform === "win32" && (arch === "arm64" || arch === "x64")) {
		return `win32-${arch}`;
	}
	if (platform === "linux" && arch === "arm64") return "linux-arm64";
	if (platform === "linux" && arch === "x64") {
		return isMusl() ? "linux-x64-musl" : "linux-x64";
	}
	return undefined;
}

/** glibc reports its version in Node's diagnostic report; musl (Alpine) doesn't. */
function isMusl(): boolean {
	const report = process.report?.getReport() as
		| { header?: { glibcVersionRuntime?: string } }
		| undefined;
	return report?.header?.glibcVersionRuntime === undefined;
}

export type EnsureUvOptions = {
	/**
	 * A uv binary to use instead of downloading one, for networks that can't reach PyPI's
	 * file host. It must be exactly {@link PINNED_UV_VERSION}. The CLI takes it from `NEON_UV`.
	 */
	override?: string | undefined;
	/** Defaults to {@link defaultCacheDir}. */
	cacheDir?: string;
	/** Defaults to the global `fetch`, which the CLI routes through `HTTPS_PROXY`. */
	fetch?: (url: string) => Promise<Response>;
	/** Defaults to this machine's. */
	platform?: UvPlatform | undefined;
	/** Defaults to {@link PINNED_UV_DOWNLOADS}; tests substitute their own. */
	downloads?: Readonly<Partial<Record<UvPlatform, UvDownload>>>;
	/** Called once before a download starts. */
	onDownload?: (download: UvDownload) => void;
};

/**
 * The path of the CLI's pinned uv, downloading it on first use.
 *
 * The wheel comes from PyPI's file host, is checked against its pinned size and sha256, and
 * its `uv` binary is unpacked into the per-user cache, under the version, so every later run
 * (including offline ones) reuses it. A binary in the cache that doesn't match the hash
 * recorded when it was unpacked is replaced.
 */
export async function ensurePinnedUv(
	options: EnsureUvOptions = {},
): Promise<string> {
	if (options.override !== undefined && options.override !== "") {
		// uv runs later from other directories, so a relative path is fixed to this one. A
		// bare name is looked up on PATH, wherever it runs.
		const override = /[\\/]/.test(options.override)
			? resolve(options.override)
			: options.override;
		await assertPinnedVersion(override);
		return override;
	}
	const platform = options.platform ?? currentUvPlatform();
	const downloads = options.downloads ?? PINNED_UV_DOWNLOADS;
	const download = platform === undefined ? undefined : downloads[platform];
	if (platform === undefined || download === undefined) {
		throw new PlatformError(
			ErrorCode.InvalidConfig,
			[
				`Packaging Python functions needs uv ${PINNED_UV_VERSION}, which the CLI downloads for macOS, Linux and Windows on x64 and arm64. This machine is ${process.platform}-${process.arch}.`,
				`To use your own copy of uv ${PINNED_UV_VERSION}, set NEON_UV to its path.`,
			].join("\n"),
		);
	}

	const dir = join(
		options.cacheDir ?? defaultCacheDir(),
		"uv",
		PINNED_UV_VERSION,
		platform,
	);
	const binary = join(dir, binaryName(platform));
	const marker = join(dir, "uv.sha256");
	const cached = await readCached(binary, marker);
	if (cached) return binary;

	options.onDownload?.(download);
	const fetchFn = options.fetch ?? ((url: string) => fetch(url));
	let wheel: Uint8Array;
	try {
		const response = await fetchFn(download.url);
		if (!response.ok) {
			throw new Error(`HTTP ${response.status} ${response.statusText}`);
		}
		wheel = new Uint8Array(await response.arrayBuffer());
	} catch (cause) {
		// The CLI prints "Could not reach the Neon API" in place of any error that has a socket
		// failure in its cause chain or says "fetch failed", which would hide both PyPI and
		// NEON_UV. So this error has no cause, and its message names the socket error instead.
		throw new PlatformError(
			ErrorCode.NetworkError,
			[
				`Couldn't download uv ${PINNED_UV_VERSION} from ${download.url}: ${describeFetchFailure(cause)}`,
				`If this network can't reach PyPI's file host, set NEON_UV to the path of a uv ${PINNED_UV_VERSION} binary.`,
			].join("\n"),
		);
	}
	const digest = sha256(wheel);
	if (wheel.length !== download.size || digest !== download.sha256) {
		throw new PlatformError(
			ErrorCode.InternalError,
			[
				`The uv ${PINNED_UV_VERSION} download from ${download.url} doesn't match its pinned checksum, so it wasn't used.`,
				`Expected sha256 ${download.sha256} (${download.size} bytes), got ${digest} (${wheel.length} bytes). A proxy or mirror may have changed it.`,
			].join("\n"),
		);
	}

	const wheelBinary = `uv-${PINNED_UV_VERSION}.data/scripts/${binaryName(platform)}`;
	const { unzipSync } = await import("fflate");
	const files = unzipSync(wheel, {
		filter: (file) => file.name === wheelBinary,
	});
	const contents = files[wheelBinary];
	if (contents === undefined) {
		throw new PlatformError(
			ErrorCode.InternalError,
			`The uv ${PINNED_UV_VERSION} wheel has no ${wheelBinary}.`,
		);
	}
	await mkdir(dir, { recursive: true });
	// Unpack beside the final name and rename, so a concurrent run never sees half a binary.
	const partial = join(dir, `uv.${process.pid}.${Date.now()}.partial`);
	try {
		await writeFile(partial, contents, { mode: 0o755 });
		await chmod(partial, 0o755);
		await rename(partial, binary);
	} finally {
		await rm(partial, { force: true });
	}
	await writeFile(marker, `${sha256(contents)}\n`);
	return binary;
}

/**
 * A failed download as one line. Node's `fetch` throws a bare "fetch failed" and keeps what
 * went wrong (`ECONNRESET`, `ENOTFOUND`, a certificate error, …) on its `cause`, so that is
 * what this names.
 */
function describeFetchFailure(error: unknown): string {
	if (!(error instanceof Error)) return String(error);
	let inner = error.cause;
	if (!(inner instanceof Error)) return error.message;
	// A connection tried on several addresses fails with an AggregateError, which has a code
	// but no message of its own; its first attempt says what happened.
	const first: unknown =
		inner instanceof AggregateError ? inner.errors[0] : undefined;
	const code =
		(inner as { code?: unknown }).code ??
		(first as { code?: unknown } | undefined)?.code;
	if (inner.message === "" && first instanceof Error) inner = first;
	const message = (inner as Error).message;
	if (typeof code !== "string" || message.includes(code)) {
		return `the connection failed: ${message || "no details"}`;
	}
	return message === ""
		? `the connection failed: ${code}`
		: `the connection failed: ${code}, ${message}`;
}

/** Whether the cache holds an intact binary: present, and matching the hash recorded for it. */
async function readCached(binary: string, marker: string): Promise<boolean> {
	const expected = (await readFile(marker, "utf8").catch(() => "")).trim();
	if (expected === "") return false;
	const contents = await readFile(binary).catch(() => undefined);
	if (contents === undefined || sha256(contents) !== expected) return false;
	// Windows keeps no executable bit; there the .exe name is what makes it runnable.
	if (process.platform !== "win32") {
		const mode = (await stat(binary)).mode;
		if ((mode & 0o111) === 0) await chmod(binary, 0o755);
	}
	return true;
}

async function assertPinnedVersion(uv: string): Promise<void> {
	let output: string;
	try {
		const result = await runCommand(uv, ["--version"], {
			cwd: process.cwd(),
		});
		output = result.stdout.trim();
	} catch (cause) {
		throw new PlatformError(
			ErrorCode.InvalidConfig,
			`NEON_UV is ${uv}, which couldn't be run: ${cause instanceof Error ? cause.message : String(cause)}`,
			{ cause },
		);
	}
	const version = /^uv (\S+)/.exec(output)?.[1];
	if (version !== PINNED_UV_VERSION) {
		throw new PlatformError(
			ErrorCode.InvalidConfig,
			`NEON_UV is ${uv}, which is ${version === undefined ? `"${output}"` : `uv ${version}`}. The CLI needs uv ${PINNED_UV_VERSION} exactly, so that every machine builds the same bundle.`,
		);
	}
}

export type EnsurePythonOptions = {
	/** The pinned uv, from {@link ensurePinnedUv}. */
	uv: string;
	/** Defaults to {@link defaultCacheDir}. */
	cacheDir?: string;
	/** Environment for uv; defaults to the CLI's own. */
	env?: NodeJS.ProcessEnv;
};

/**
 * A uv-managed CPython 3.14, installed through the pinned uv on first use. The CLI uses it to
 * find the app and to compile bytecode, always with `-I`, so no Python of the developer's is
 * needed. It lives in the CLI's own cache, and `--no-bin` keeps the install from adding a
 * `python3.14` to the developer's PATH.
 */
export async function ensureUvPython(
	options: EnsurePythonOptions,
): Promise<string> {
	const installDir = join(options.cacheDir ?? defaultCacheDir(), "python");
	const env = {
		...(options.env ?? process.env),
		UV_PYTHON_INSTALL_DIR: installDir,
	};
	const find = () =>
		runCommand(
			options.uv,
			[
				"python",
				"find",
				// Not a virtual environment: an activated one, or the project's .venv, would
				// otherwise be found first.
				"--system",
				"--managed-python",
				"--no-python-downloads",
				"3.14",
			],
			{
				cwd: process.cwd(),
				env,
			},
		);
	const found = await find();
	if (found.code === 0) return found.stdout.trim();

	const installed = await runCommand(
		options.uv,
		["python", "install", "--no-bin", "3.14"],
		{ cwd: process.cwd(), env },
	);
	if (installed.code !== 0) {
		throw new PlatformError(
			ErrorCode.NetworkError,
			[
				"Couldn't install Python 3.14 with uv, which the CLI needs to package Python functions:",
				`${installed.stderr}\n${installed.stdout}`.trim(),
			].join("\n"),
		);
	}
	const after = await find();
	if (after.code !== 0) {
		throw new PlatformError(
			ErrorCode.InternalError,
			`uv installed Python 3.14 but can't find it:\n${after.stderr.trim()}`,
		);
	}
	return after.stdout.trim();
}

function sha256(data: Uint8Array): string {
	return createHash("sha256").update(data).digest("hex");
}
