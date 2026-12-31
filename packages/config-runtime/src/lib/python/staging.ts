import { spawn } from "node:child_process";
import {
	chmod,
	copyFile,
	lstat,
	mkdir,
	readdir,
	realpath,
	stat,
} from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { ErrorCode, PlatformError } from "@neon/config";

/** Directory names never copied, at any depth: tool state and caches, never app code. */
const EXCLUDED_DIRECTORIES = new Set([
	".git",
	".venv",
	"__pycache__",
	"node_modules",
]);

/**
 * Names left out at the top of the copy only. The config file isn't part of the function,
 * and the CLI's `.neon` context file would collide with the bundle's own `.neon/` directory.
 */
const EXCLUDED_AT_ROOT = new Set([
	// The names `loadConfigFromFile` looks for.
	"neon.ts",
	"neon.mts",
	"neon.js",
	"neon.mjs",
	".neon",
]);

/** `.env` and `.env.*` hold local secrets; the function's environment comes from neon.ts. */
const isEnvFile = (name: string): boolean =>
	name === ".env" || name.startsWith(".env.");

export type StageSourceOptions = {
	/** The function's key in neon.ts, for messages. */
	slug: string;
	/** The function's source directory. */
	source: string;
	/**
	 * Where the copy goes. Created if missing; it must be empty, and outside `source`, so the
	 * developer's directory is never written to.
	 */
	destination: string;
	/** Files or directory trees to leave out, as absolute paths. */
	exclude?: readonly string[];
	/** The git executable used to read ignore rules. Defaults to `git` on `PATH`. */
	git?: string;
};

export type StagedSource = {
	/** Every file written into `destination`, relative to it, with `/` separators, sorted. */
	files: string[];
};

/**
 * Copy a function's source directory into a staging directory, which the build step and
 * the bundle then work from.
 *
 * Inside a git work tree, what git ignores stays out: nested `.gitignore` files,
 * `.git/info/exclude` and the user's global excludes all count, which only git itself gets
 * exactly right, so it is asked. Tracked files are copied even when an ignore rule matches
 * them, as git does. Outside a work tree everything is a candidate. Either way the fixed
 * exclusions apply: `.git/`, `.venv/`, `__pycache__/`, `node_modules/` and `.env` files at
 * any depth, and neon.ts and the `.neon` context file at the top.
 *
 * A symlink that resolves inside `source` is copied as what it points to, a file or a
 * whole directory. One that resolves outside `source`, or doesn't resolve, fails the copy
 * and names it: the bundle must not depend on files that only exist on this machine.
 */
export async function stageSource(
	options: StageSourceOptions,
): Promise<StagedSource> {
	const { slug } = options;
	const git = options.git ?? "git";
	const source = await realSourceDirectory(slug, options.source);
	const destination = resolve(options.destination);
	await prepareDestination(slug, source, destination);
	const excluded = (
		await Promise.all((options.exclude ?? []).map(excludedPaths))
	).flat();

	const copier = new Copier(slug, source, destination, excluded, git);
	await copier.copySource();
	if (copier.files.length === 0 && (await readdir(source)).length > 0) {
		// Most likely git ignores the whole directory, such as a generated one.
		throw new PlatformError(
			ErrorCode.InvalidConfig,
			[
				`Function "${slug}": nothing in ${source} would be deployed. Every file there is ignored by git or left out as tool state (.venv, node_modules, .env files).`,
				"If git ignores the directory, stop ignoring it, or add the files to git.",
			].join("\n"),
		);
	}
	return { files: copier.files.sort() };
}

/**
 * The real paths to leave out for one excluded entry. Its directory is resolved as the
 * source is, so the path matches how the copy reaches it. When the file is a symlink, its
 * target is left out too: the link must neither be copied as what it points to, nor fail
 * the copy for pointing outside the source.
 */
async function excludedPaths(path: string): Promise<string[]> {
	const given = resolve(path);
	const inRealDirectory = await realpath(dirname(given)).then(
		(dir) => join(dir, basename(given)),
		() => given,
	);
	const target = await realpath(given).catch(() => undefined);
	return target === undefined || target === inRealDirectory
		? [inRealDirectory]
		: [inRealDirectory, target];
}

/**
 * How a directory's entries are chosen: `git` asks git which aren't ignored, `walk` takes
 * everything. Both then apply the fixed exclusions.
 */
type ListingMode = "git" | "walk";

class Copier {
	readonly files: string[] = [];
	/** Real paths of the directories being copied right now, to catch symlink cycles. */
	private readonly copying = new Set<string>();
	/** Whether a directory is a virtual environment, by its path. */
	private readonly venvs = new Map<string, Promise<boolean>>();

	constructor(
		private readonly slug: string,
		private readonly sourceRoot: string,
		private readonly destinationRoot: string,
		private readonly excluded: readonly string[],
		private readonly git: string,
	) {}

	/** Copy the source directory, asking git about ignores when it is in a work tree. */
	async copySource(): Promise<void> {
		await this.copyDirectory(this.sourceRoot, "", "git");
	}

	/**
	 * Copy `realDir` to `relativeTo` inside the destination. `realDir` is a real path: a
	 * directory in the tree, or the target of a symlink being copied in its place.
	 */
	private async copyDirectory(
		realDir: string,
		relativeTo: string,
		mode: ListingMode,
	): Promise<void> {
		this.copying.add(realDir);
		try {
			const listed =
				mode === "git"
					? await gitListing(this.slug, realDir, this.git)
					: undefined;
			if (listed !== undefined) {
				// git lists files, plus nested repositories and submodules as directories,
				// which it doesn't look into; each of those is a work tree of its own.
				for (const path of listed) {
					await this.copyEntry(realDir, relativeTo, path, "git");
				}
				return;
			}
			for (const name of await readdir(realDir)) {
				// A nested repository found while walking has ignore rules of its own.
				const nested =
					(await lstat(join(realDir, name, ".git")).catch(
						() => null,
					)) !== null;
				await this.copyEntry(
					realDir,
					relativeTo,
					name,
					nested ? "git" : "walk",
				);
			}
		} finally {
			this.copying.delete(realDir);
		}
	}

	private async copyEntry(
		realDir: string,
		relativeTo: string,
		path: string,
		directoryMode: ListingMode,
	): Promise<void> {
		const segments = path.split("/").filter((segment) => segment !== "");
		const destinationPath = joinRelative(relativeTo, segments.join("/"));
		const absolute = join(realDir, ...segments);
		// By where it really is too: a linked directory reaches a file under another path.
		if (
			this.isExcluded(destinationPath, segments) ||
			this.isExcludedPath(absolute)
		)
			return;

		// A virtual environment by any name (venv/, env/): git lists its files one by one, and
		// walking reaches the directory itself.
		for (let depth = 1; depth <= segments.length; depth++) {
			if (await this.isVenv(join(realDir, ...segments.slice(0, depth))))
				return;
		}
		const stats = await lstat(absolute).catch(() => null);
		// git lists files deleted from the work tree, and sparse checkouts, from the index.
		if (stats === null) return;

		if (stats.isSymbolicLink()) {
			await this.copySymlink(absolute, destinationPath);
			return;
		}
		// Git still lists indexed descendants after a parent becomes a symlink.
		// lstat only identifies a link at the last path component.
		if (
			segments.length > 1 &&
			this.excluded.length > 0 &&
			this.isExcludedPath(await realpath(absolute))
		)
			return;
		if (stats.isDirectory()) {
			await this.copyDirectory(absolute, destinationPath, directoryMode);
		} else if (stats.isFile()) {
			await this.copyFile(absolute, destinationPath, stats.mode);
		}
		// Sockets, FIFOs and devices aren't files a function can ship.
	}

	private async copySymlink(link: string, destinationPath: string) {
		const shown = relative(this.sourceRoot, link) || ".";
		const target = await realpath(link).catch(() => undefined);
		if (target === undefined) {
			throw new PlatformError(
				ErrorCode.InvalidConfig,
				`Function "${this.slug}": the symlink ${shown} doesn't resolve to anything. Fix or remove it.`,
			);
		}
		// Another name for a file left out, such as the env file: left out too.
		if (this.isExcludedPath(target)) return;
		if (!isInside(target, this.sourceRoot)) {
			throw new PlatformError(
				ErrorCode.InvalidConfig,
				[
					`Function "${this.slug}": the symlink ${shown} points outside the function's source directory, to ${target}.`,
					"A deployed function only gets its own directory, so the file wouldn't be there. Copy it into the directory, or point `source` at a directory that contains both.",
				].join("\n"),
			);
		}
		const stats = await stat(target);
		if (stats.isDirectory()) {
			if (this.copying.has(target)) {
				throw new PlatformError(
					ErrorCode.InvalidConfig,
					`Function "${this.slug}": the symlink ${shown} points at a directory that contains it, so copying it would never end. Remove it.`,
				);
			}
			// A linked directory ships whole, apart from the fixed exclusions: linking it is
			// asking for it, even when its real location is ignored (a build output, say).
			await this.copyDirectory(target, destinationPath, "walk");
		} else if (stats.isFile()) {
			await this.copyFile(target, destinationPath, stats.mode);
		}
	}

	private async copyFile(
		from: string,
		destinationPath: string,
		mode: number,
	) {
		const to = join(this.destinationRoot, ...destinationPath.split("/"));
		await mkdir(dirname(to), { recursive: true });
		await copyFile(from, to);
		// The bundle records Unix modes, so executable scripts keep working once deployed.
		await chmod(to, mode & 0o777);
		this.files.push(destinationPath);
	}

	/** Every virtual environment has a pyvenv.cfg at its top. */
	private isVenv(dir: string): Promise<boolean> {
		let known = this.venvs.get(dir);
		if (known === undefined) {
			known = lstat(join(dir, "pyvenv.cfg")).then(
				(stats) => stats.isFile(),
				() => false,
			);
			this.venvs.set(dir, known);
		}
		return known;
	}

	private isExcludedPath(path: string): boolean {
		return this.excluded.some((root) => isInside(path, root));
	}

	private isExcluded(destinationPath: string, segments: string[]): boolean {
		if (segments.some((segment) => EXCLUDED_DIRECTORIES.has(segment)))
			return true;
		// A .env/ directory too: git lists its files one by one.
		if (segments.some(isEnvFile)) return true;
		// git lists a file under a root `.neon/` as one path, which walking never reaches.
		if (EXCLUDED_AT_ROOT.has(destinationPath.split("/")[0] ?? ""))
			return true;
		return this.isExcludedPath(
			join(this.sourceRoot, ...destinationPath.split("/")),
		);
	}
}

/**
 * The entries git doesn't ignore in `dir`, relative to it, or `undefined` when `dir` isn't
 * in a git work tree.
 */
async function gitListing(
	slug: string,
	dir: string,
	git: string,
): Promise<string[] | undefined> {
	const inside = await run(git, ["rev-parse", "--is-inside-work-tree"], dir);
	if (inside.kind === "missing") {
		if (await hasGitAbove(dir)) {
			throw new PlatformError(
				ErrorCode.InvalidConfig,
				`Function "${slug}": ${dir} is in a git repository, but \`${git}\` couldn't be run to read its ignore rules. Install git, or make it available on PATH.`,
			);
		}
		return undefined;
	}
	if (inside.kind === "failed" && (await hasGitAbove(dir))) {
		// Not "outside a work tree": git couldn't read this one, such as a checkout owned by
		// another user ("detected dubious ownership"). Copying everything would ship what it
		// ignores.
		throw new PlatformError(
			ErrorCode.InvalidConfig,
			`Function "${slug}": ${dir} is in a git repository, but \`${git} rev-parse\` failed, so its ignore rules can't be read: ${inside.stderr.trim()}`,
		);
	}
	if (inside.kind !== "ok" || inside.stdout.trim() !== "true")
		return undefined;

	const listed = await run(
		git,
		["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
		dir,
	);
	if (listed.kind !== "ok") {
		throw new PlatformError(
			ErrorCode.InvalidConfig,
			`Function "${slug}": \`git ls-files\` failed in ${dir}: ${listed.kind === "failed" ? listed.stderr.trim() : "git is missing"}`,
		);
	}
	// A nested repository is listed as `path/`, a submodule as its bare path, and a file
	// with a merge conflict once per stage.
	const paths = listed.stdout
		.split("\0")
		.filter((raw) => raw !== "")
		.map((raw) => (raw.endsWith("/") ? raw.slice(0, -1) : raw));
	return [...new Set(paths)];
}

async function hasGitAbove(dir: string): Promise<boolean> {
	let current = dir;
	for (;;) {
		if ((await lstat(join(current, ".git")).catch(() => null)) !== null)
			return true;
		const parent = dirname(current);
		if (parent === current) return false;
		current = parent;
	}
}

/**
 * git's environment: paths come back byte for byte, not quoted or translated, and git finds
 * the repository from the directory it runs in. Hooks export GIT_DIR, GIT_WORK_TREE and
 * GIT_INDEX_FILE, which would point it at the hook's repository from anywhere.
 */
function gitEnv(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {
		...process.env,
		GIT_OPTIONAL_LOCKS: "0",
		LC_ALL: "C",
	};
	for (const name of [
		"GIT_DIR",
		"GIT_WORK_TREE",
		"GIT_INDEX_FILE",
		"GIT_COMMON_DIR",
		"GIT_PREFIX",
	]) {
		delete env[name];
	}
	return env;
}

type RunResult =
	| { kind: "ok"; stdout: string }
	| { kind: "failed"; stderr: string }
	| { kind: "missing" };

function run(command: string, args: string[], cwd: string): Promise<RunResult> {
	return new Promise((resolvePromise) => {
		const child = spawn(command, args, {
			cwd,
			stdio: ["ignore", "pipe", "pipe"],
			// Paths must come back byte for byte, not quoted or translated.
			env: gitEnv(),
		});
		const stdout: Buffer[] = [];
		const stderr: Buffer[] = [];
		child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
		child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
		child.on("error", (err: NodeJS.ErrnoException) => {
			resolvePromise(
				err.code === "ENOENT"
					? { kind: "missing" }
					: { kind: "failed", stderr: err.message },
			);
		});
		child.on("close", (code) => {
			resolvePromise(
				code === 0
					? {
							kind: "ok",
							stdout: Buffer.concat(stdout).toString("utf8"),
						}
					: {
							kind: "failed",
							stderr: Buffer.concat(stderr).toString("utf8"),
						},
			);
		});
	});
}

async function realSourceDirectory(
	slug: string,
	source: string,
): Promise<string> {
	const real = await realpath(source).catch(() => undefined);
	const stats = real === undefined ? undefined : await stat(real);
	if (real === undefined || !stats?.isDirectory()) {
		throw new PlatformError(
			ErrorCode.InvalidConfig,
			`Function "${slug}": source ${source} isn't a directory. A Python function's source is the directory holding its pyproject.toml.`,
		);
	}
	return real;
}

async function prepareDestination(
	slug: string,
	source: string,
	destination: string,
): Promise<void> {
	// Compare real paths: the destination may not exist yet, so resolve its nearest parent.
	let existing = destination;
	while ((await lstat(existing).catch(() => null)) === null) {
		const parent = dirname(existing);
		if (parent === existing) break;
		existing = parent;
	}
	const realExisting = await realpath(existing);
	const realDestination = join(realExisting, relative(existing, destination));
	if (isInside(realDestination, source)) {
		throw new PlatformError(
			ErrorCode.InternalError,
			`Function "${slug}": the staging directory ${destination} is inside the source directory ${source}. It must be somewhere else, so the source is never written to.`,
		);
	}
	await mkdir(destination, { recursive: true });
	if ((await readdir(destination)).length > 0) {
		throw new PlatformError(
			ErrorCode.InternalError,
			`Function "${slug}": the staging directory ${destination} isn't empty.`,
		);
	}
}

function isInside(path: string, root: string): boolean {
	return (
		path === root || path.startsWith(root.endsWith(sep) ? root : root + sep)
	);
}

function joinRelative(base: string, path: string): string {
	return base === "" ? path : `${base}/${path}`;
}
