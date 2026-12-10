import { lstat, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix, relative, resolve, sep } from "node:path";
import {
	ErrorCode,
	PlatformError,
	type ResolvedFunctionConfig,
} from "@neon/config";
import { assertEntrypointModule } from "./app.js";
import { runBuildStep } from "./build-step.js";
import { compileBytecode } from "./bytecode.js";
import { findUvLock } from "./detect.js";
import { writeFunctionJson } from "./function-json.js";
import { type InstalledDistribution, installDependencies } from "./install.js";
import { checkSharedLibraries } from "./shared-libraries.js";
import { stageSource } from "./staging.js";
import { bundleMode } from "./unix-modes.js";
import { ensurePinnedUv, ensureUvPython } from "./uv.js";

/** Where the bundle's copy of the function's directory is mounted in the VM. */
const BUNDLE_ROOT_IN_VM = "/opt/function";

/** The limits a python314 bundle must meet: the platform's, which the converter enforces. */
export type PythonBundleLimits = {
	/** The uploaded ZIP. */
	maxZipBytes: number;
	/** Every file, uncompressed. */
	maxTotalBytes: number;
	/** Files in the archive. */
	maxEntries: number;
};

export const PYTHON_BUNDLE_LIMITS: PythonBundleLimits = {
	maxZipBytes: 256 * 1024 * 1024,
	maxTotalBytes: 1024 * 1024 * 1024,
	maxEntries: 262_144,
};

/**
 * The most files the ZIP writer can record. fflate writes no ZIP64 records, so the
 * archive's entry count is 16 bits, and a larger count would corrupt the archive. 0xFFFF
 * itself tells a reader to look for a ZIP64 record, so the limit is one below it.
 */
export const ZIP_WRITER_MAX_ENTRIES = 65_534;

export type PythonBundleOptions = {
	/** The function's key in neon.ts, for messages. */
	slug: string;
	/** The function's source directory, holding its pyproject.toml. */
	source: string;
	/** The ASGI app as `module:attr`. */
	entrypoint: string;
	/** A shell command run in the staged copy before packaging (neon.ts `build`). */
	build?: string | undefined;
	/** The function's environment from neon.ts, which the build command sees. */
	env?: Readonly<Record<string, string>> | undefined;
	/** Further files to leave out of the copy, as absolute paths. */
	exclude?: readonly string[] | undefined;
	/**
	 * A uv binary to use instead of downloading the pinned one, which the CLI takes from
	 * `NEON_UV`. Ignored when `uv` is given.
	 */
	uvOverride?: string | undefined;
	/** The pinned uv and a Python 3.14 to use, for tests; resolved otherwise. */
	uv?: string | undefined;
	python?: string | undefined;
	/** Environment for uv and the build command; defaults to the process's. */
	processEnv?: NodeJS.ProcessEnv | undefined;
	limits?: PythonBundleLimits | undefined;
	/** One line per packaging step, for the CLI's output. */
	onProgress?: ((message: string) => void) | undefined;
	/** Things the developer should look at; the bundle is still built. */
	onWarning?: ((message: string) => void) | undefined;
	/** The build command's output as it arrives. */
	onBuildOutput?: ((chunk: string) => void) | undefined;
};

export type PythonBundle = {
	/** The archive to upload with runtime `python314`. */
	zip: Uint8Array;
	/** Installed distributions, sorted by name. */
	distributions: InstalledDistribution[];
	files: number;
	uncompressedBytes: number;
};

/** The parts of a python314 function's neon.ts declaration its bundle is built from. */
export function pythonBundleOptionsFor(
	fn: Pick<
		ResolvedFunctionConfig,
		"slug" | "source" | "entrypoint" | "build" | "env"
	>,
): Pick<
	PythonBundleOptions,
	"slug" | "source" | "entrypoint" | "build" | "env"
> {
	if (!fn.entrypoint) {
		throw new PlatformError(
			ErrorCode.InvalidConfig,
			`Function "${fn.slug}" is a python314 function without an entrypoint. Set its entrypoint in neon.ts to the ASGI app as module:attr, such as "main:app".`,
		);
	}
	return {
		slug: fn.slug,
		source: fn.source,
		entrypoint: fn.entrypoint,
		build: fn.build,
		env: fn.env,
	};
}

/**
 * Package a python314 function for deploy: copy its source into a staging directory, run
 * its build command there, install its locked dependencies for Linux arm64, check that the
 * entrypoint's module is in the bundle, write `.neon/function.json`, compile bytecode,
 * check its compiled code against the runtime's libraries, and ZIP the result with each
 * file's Unix mode, so console scripts and binaries a wheel ships stay executable.
 *
 * The app's attribute isn't checked: a wrong one shows on the first request, in the
 * runtime's load error. The developer's directory is never written to.
 */
export async function buildPythonFunctionBundle(
	options: PythonBundleOptions,
): Promise<PythonBundle> {
	const { slug, onProgress } = options;
	// Resolved once: the build step runs uv from the staged copy, where a relative path
	// would name something else.
	const source = resolve(options.source);
	// Before anything else: a missing lock would otherwise surface as the build command's
	// or uv export's failure.
	await findUvLock({ slug, source });
	const processEnv = options.processEnv ?? process.env;
	const uv =
		options.uv ?? (await ensurePinnedUv({ override: options.uvOverride }));
	const staged = await mkdtemp(join(tmpdir(), "neon-python-bundle-"));
	try {
		const copied = await stageSource({
			slug,
			source,
			destination: staged,
			...(options.exclude ? { exclude: options.exclude } : {}),
		});
		onProgress?.(`Copied ${count(copied.files.length, "source file")}`);

		// The CLI's own Python 3.14 runs the build, builds any source distribution and
		// compiles the bytecode.
		const python =
			options.python ?? (await ensureUvPython({ uv, env: processEnv }));
		if (options.build) {
			onProgress?.(`Running the build command: ${options.build}`);
			const built = await runBuildStep({
				slug,
				uv,
				python,
				staged,
				project: source,
				build: options.build,
				env: buildEnv(processEnv, options.env),
				onOutput: options.onBuildOutput,
			});
			for (const warning of built.warnings) options.onWarning?.(warning);
		}

		const sitePackages = join(staged, ".neon", "site-packages");
		// uv reads the workspace and the lock where they are; only the project's own
		// metadata is built, from the copy.
		const installed = await installDependencies({
			slug,
			uv,
			project: source,
			projectCopy: staged,
			target: sitePackages,
			env: processEnv,
			python,
		});
		onProgress?.(
			`Installed ${count(installed.distributions.length, "package")} for Linux arm64 from uv.lock`,
		);

		const roots = [staged];
		if (installed.packaged) {
			// The .pth names the project's source root in the VM; the module may live there.
			const inBundle = posix.relative(
				BUNDLE_ROOT_IN_VM,
				installed.packaged.sourceRoot,
			);
			if (inBundle && !inBundle.startsWith("..")) {
				roots.push(join(staged, ...inBundle.split("/")));
			}
		}
		roots.push(sitePackages);
		await assertEntrypointModule({
			slug,
			entrypoint: options.entrypoint,
			roots,
		});
		await writeFunctionJson(staged, options.entrypoint);
		onProgress?.(`App ${options.entrypoint}`);

		const bytecode = await compileBytecode({
			python,
			directories: [{ path: staged, recordedAs: BUNDLE_ROOT_IN_VM }],
		});
		for (const failed of bytecode.failed) {
			options.onWarning?.(
				`${slug}: ${failed.file} isn't valid Python 3.14, so it ships uncompiled: ${failed.message}`,
			);
		}

		const libraries = await checkSharedLibraries({ slug, root: staged });
		for (const warning of libraries.warnings) options.onWarning?.(warning);

		const limits = options.limits ?? PYTHON_BUNDLE_LIMITS;
		const archive = await zipStagedBundle(slug, staged, limits);
		onProgress?.(
			`Bundle: ${count(archive.files, "file")}, ${mib(archive.uncompressedBytes)} uncompressed, ${mib(archive.zip.length)} compressed`,
		);
		return { ...archive, distributions: installed.distributions };
	} finally {
		await rm(staged, { recursive: true, force: true });
	}
}

/**
 * The build command's environment: the CLI's, with the function's from neon.ts over it. An
 * empty value is how a deploy removes a variable, so the deployed function won't have it,
 * and neither does the build.
 */
function buildEnv(
	processEnv: NodeJS.ProcessEnv,
	functionEnv: Readonly<Record<string, string>> | undefined,
): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...processEnv };
	for (const [key, value] of Object.entries(functionEnv ?? {})) {
		if (value === "") delete env[key];
		else env[key] = value;
	}
	return env;
}

type StagedArchive = Omit<PythonBundle, "distributions">;

/**
 * ZIP a staged bundle with each file's Unix mode in its external attributes. Fails, naming
 * the largest parts, when the bundle is over a limit.
 */
export async function zipStagedBundle(
	slug: string,
	root: string,
	limits: PythonBundleLimits = PYTHON_BUNDLE_LIMITS,
): Promise<StagedArchive> {
	const entries: Record<string, [Uint8Array, { os: number; attrs: number }]> =
		{};
	let total = 0;
	let files = 0;
	const maxEntries = Math.min(limits.maxEntries, ZIP_WRITER_MAX_ENTRIES);
	const walk = async (dir: string): Promise<void> => {
		for (const entry of await readdir(dir, { withFileTypes: true })) {
			const path = join(dir, entry.name);
			if (entry.isDirectory()) {
				await walk(path);
				continue;
			}
			const name = relative(root, path).split(sep).join("/");
			if (!entry.isFile()) {
				// The copy of the source has only files, so the build command left it.
				throw new PlatformError(
					ErrorCode.InvalidConfig,
					[
						`Function "${slug}": the bundle has ${name}, which ${entry.isSymbolicLink() ? "is a symlink" : "isn't a regular file"}. The build command left it there, and a bundle can only hold files.`,
						"Copy what it points to instead, or remove it (and directories the build only needed, such as node_modules) at the end of the build command.",
					].join("\n"),
				);
			}
			files += 1;
			if (files > maxEntries) {
				throw new PlatformError(
					ErrorCode.InvalidConfig,
					`Function "${slug}" bundle has more than ${maxEntries} files, the limit${maxEntries < limits.maxEntries ? " of the CLI's ZIP writer" : ""}.\n\n${await describeLargest(root)}`,
				);
			}
			// Sizes are added up before anything is read, so an oversized bundle fails at the
			// limit rather than by running out of memory.
			total += (await stat(path)).size;
			if (total > limits.maxTotalBytes) {
				throw new PlatformError(
					ErrorCode.InvalidConfig,
					`Function "${slug}" bundle is more than ${mib(limits.maxTotalBytes)} uncompressed, the limit.\n\n${await describeLargest(root)}`,
				);
			}
			const data = new Uint8Array(await readFile(path));
			// 0o100000 marks a regular file, as zip tools record it on Unix.
			entries[name] = [
				data,
				{
					os: 3,
					attrs: ((0o100000 | (await bundleMode(path))) << 16) >>> 0,
				},
			];
		}
	};
	await walk(root);
	const { zipSync } = await import("fflate");
	const zip = zipSync(entries, { level: 6 });
	if (zip.length > limits.maxZipBytes) {
		throw new PlatformError(
			ErrorCode.InvalidConfig,
			`Function "${slug}" bundle is ${mib(zip.length)} compressed; the limit is ${mib(limits.maxZipBytes)}.\n\n${await describeLargest(root)}`,
		);
	}
	return { zip, files, uncompressedBytes: total };
}

/** The biggest installed packages and source directories, uncompressed. */
async function describeLargest(root: string): Promise<string> {
	const sitePackages = join(root, ".neon", "site-packages");
	const sizes = new Map<string, number>();
	const add = async (dir: string, label: (name: string) => string) => {
		for (const entry of await readdir(dir, { withFileTypes: true }).catch(
			() => [],
		)) {
			if (dir === root && entry.name === ".neon") continue;
			const name = label(entry.name);
			sizes.set(
				name,
				(sizes.get(name) ?? 0) + (await sizeOf(join(dir, entry.name))),
			);
		}
	};
	await add(sitePackages, (name) => name);
	await add(root, (name) => `${name} (the function's source)`);
	const largest = [...sizes.entries()]
		.sort(([, a], [, b]) => b - a)
		.slice(0, 5)
		.map(([name, size]) => `  ${mib(size).padStart(10)}  ${name}`);
	return `Largest parts:\n${largest.join("\n")}`;
}

async function sizeOf(path: string): Promise<number> {
	// lstat: a symlink the build left behind may dangle or point back up.
	const info = await lstat(path);
	if (!info.isDirectory()) return info.size;
	let total = 0;
	for (const name of await readdir(path))
		total += await sizeOf(join(path, name));
	return total;
}

const mib = (bytes: number): string =>
	`${(bytes / (1024 * 1024)).toFixed(1)} MiB`;

const count = (n: number, noun: string): string =>
	`${n} ${noun}${n === 1 ? "" : "s"}`;
