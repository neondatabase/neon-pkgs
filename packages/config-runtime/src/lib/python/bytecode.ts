import { readdir } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { join, posix } from "node:path";
import { ErrorCode, PlatformError } from "@neon/config";
import { runPythonHelper } from "./helper.js";

export type BytecodeDirectory = {
	/** A directory to compile every `.py` file under. */
	path: string;
	/**
	 * Where that directory will be in the VM, such as `/opt/function`. Each `.pyc` records
	 * its source's path there instead of this machine's, so no build path ships.
	 */
	recordedAs: string;
};

export type BytecodeResult = {
	compiled: number;
	/** Files left uncompiled because they aren't valid Python 3.14, for a warning each. */
	failed: { file: string; message: string }[];
};

/** Files per helper process: large enough to amortise starting Python, small enough to spread. */
const BATCH_SIZE = 400;

/**
 * Compile every `.py` under the given directories to `__pycache__/*.cpython-314.pyc`, with
 * hash-based `unchecked-hash` invalidation (PEP 552).
 *
 * The bundle is read-only, so Python can't cache bytecode there and would recompile every
 * import on every cold start. Ordinary `.pyc` files check the source's modification time, and
 * the platform stores every file with mtime 0, so they would never match. An unchecked hash
 * is right because the bundle never changes after it is built. uv's own `--compile-bytecode`
 * writes timestamp-based files (checked-hash ones under `SOURCE_DATE_EPOCH`) and records the
 * build machine's paths, so the CLI compiles them itself.
 *
 * A file that doesn't compile, such as an old Python 2 script or a template with a `.py`
 * name, is skipped and reported rather than failing the deploy.
 */
export async function compileBytecode(options: {
	/** A Python 3.14 interpreter: the version a `.pyc` is built for is the one that writes it. */
	python: string;
	directories: readonly BytecodeDirectory[];
	/** Helper processes at once. Defaults to the machine's parallelism, at most 8. */
	concurrency?: number;
}): Promise<BytecodeResult> {
	const files: [string, string][] = [];
	for (const directory of options.directories) {
		for (const relativePath of await pythonFiles(directory.path)) {
			files.push([
				join(directory.path, ...relativePath.split("/")),
				posix.join(directory.recordedAs, relativePath),
			]);
		}
	}

	const batches: [string, string][][] = [];
	for (let i = 0; i < files.length; i += BATCH_SIZE) {
		batches.push(files.slice(i, i + BATCH_SIZE));
	}
	const concurrency = Math.max(
		1,
		options.concurrency ?? Math.min(8, availableParallelism()),
	);
	const result: BytecodeResult = { compiled: 0, failed: [] };
	let next = 0;
	const worker = async () => {
		while (next < batches.length) {
			const batch = batches[next++];
			if (batch === undefined) return;
			const response = await runPythonHelper<BytecodeResult>(
				options.python,
				{
					command: "compile",
					files: batch,
				},
			);
			if ("error" in response) {
				throw new PlatformError(
					ErrorCode.InternalError,
					`Compiling bytecode failed: ${JSON.stringify(response.error)}`,
				);
			}
			result.compiled += response.ok.compiled;
			result.failed.push(...response.ok.failed);
		}
	};
	await Promise.all(
		Array.from({ length: Math.min(concurrency, batches.length) }, worker),
	);
	result.failed.sort((a, b) => a.file.localeCompare(b.file));
	return result;
}

/** Every `.py` file under `root`, relative with `/` separators, skipping `__pycache__`. */
async function pythonFiles(root: string): Promise<string[]> {
	const found: string[] = [];
	const walk = async (dir: string, prefix: string) => {
		for (const entry of await readdir(dir, { withFileTypes: true })) {
			const relativePath =
				prefix === "" ? entry.name : `${prefix}/${entry.name}`;
			if (entry.isDirectory()) {
				if (entry.name !== "__pycache__")
					await walk(join(dir, entry.name), relativePath);
			} else if (entry.isFile() && entry.name.endsWith(".py")) {
				found.push(relativePath);
			}
		}
	};
	await walk(root, "");
	return found.sort();
}
