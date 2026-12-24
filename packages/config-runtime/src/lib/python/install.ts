import {
	chmod,
	cp,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	realpath,
	rename,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, posix, relative, resolve, sep, win32 } from "node:path";
import { ErrorCode, PlatformError } from "@neon/config";
import { runCommand } from "./run-command.js";

/** The platform every Python bundle is built for: Linux arm64, CPython 3.14. */
export const TARGET_PYTHON_PLATFORM = "aarch64-manylinux_2_40";
export const TARGET_PYTHON_VERSION = "3.14";
/** The interpreter in the runtime image, which console scripts must name. */
export const RUNTIME_PYTHON = "/usr/bin/python3.14";
/** Where the bundle is mounted in the VM. */
export const RUNTIME_ROOT = "/opt/function";

const WHEEL_HINT = [
	"To use a prebuilt manylinux wheel, run `uv add --no-sync <path-to-wheel.whl>` in the function's directory.",
	"https://neon.com/docs/compute/functions/python#dependencies-with-compiled-code",
].join("\n");

/**
 * Packages that publish only C source, which can't be built for Linux arm64 here, and what
 * to use instead. Keyed by normalized name.
 */
export const KNOWN_REPLACEMENTS: Readonly<Record<string, string>> = {
	psycopg2: "psycopg (which uses the runtime's libpq) or psycopg2-binary",
	mysqlclient: "pymysql",
	"cx-oracle": "oracledb",
};

export type InstallDependenciesOptions = {
	/** The function's key in neon.ts, for messages. */
	slug: string;
	/** The CLI's pinned uv. */
	uv: string;
	/**
	 * The function's project directory, holding its pyproject.toml, where it is in the
	 * developer's tree: uv finds the workspace and the lock from here.
	 */
	project: string;
	/**
	 * A copy of `project` to build a packaged project's own metadata from, and to find its
	 * source root in, so that no build backend writes into the developer's tree. Defaults
	 * to `project`.
	 */
	projectCopy?: string;
	/** Where packages are installed: the bundle's `.neon/site-packages`. */
	target: string;
	/**
	 * Where `project` is in the VM. A packaged project's `.pth` points under it. Defaults to
	 * `/opt/function`, where the bundle's copy of the function's directory is mounted.
	 */
	projectInVm?: string;
	/** Environment for uv; defaults to the CLI's own. */
	env?: NodeJS.ProcessEnv;
	/**
	 * The Python 3.14 uv builds any source distribution with: the CLI's own. Without it uv
	 * uses whatever interpreter it finds, which varies by machine.
	 */
	python?: string;
};

export type InstalledDistribution = {
	name: string;
	version: string;
	/** Built from a source distribution on this machine rather than installed from a wheel. */
	built: boolean;
	tags: string[];
};

export type InstalledDependencies = {
	/** The uv workspace root the export and install ran from. */
	workspaceRoot: string;
	/** The project's name, as uv reports it. */
	name: string;
	/** Every distribution in `target`, sorted by name. The project itself isn't one. */
	distributions: InstalledDistribution[];
	/**
	 * Set when uv treats the project as a package: its metadata and entry points were
	 * installed, with a `.pth` naming its source root in the VM.
	 */
	packaged?: { pth: string; sourceRoot: string };
};

/**
 * Install a Python function's locked dependencies for Linux arm64 and Python 3.14.
 *
 * Runs the CLI's own uv from the uv workspace root, so the relative paths uv writes for
 * path dependencies resolve:
 *
 *   uv export --package <member> --locked --no-dev --no-emit-project --no-editable
 *   uv pip install --target <target> --python-platform aarch64-manylinux_2_40
 *     --python-version 3.14 --no-deps -r <exported>
 *
 * `--locked` fails when uv.lock doesn't match pyproject.toml, so the bundle is exactly what
 * was locked. `--no-editable` installs path and workspace dependencies as real packages:
 * editable ones would become `.pth` files naming this machine's paths.
 *
 * Every installed distribution must be a Linux arm64 wheel or pure Python. A source
 * distribution uv built here is kept only if the result is pure Python: compiled code built
 * on this machine is built against its libraries, not the runtime's.
 *
 * When uv treats the project as a package (`[build-system]` present and `tool.uv.package`
 * not false, which uv's own export reports), its metadata and entry points are installed,
 * like `uv sync`'s editable install, with a `.pth` naming its source root in the VM. The code
 * itself runs from the bundle's copy of the function's directory.
 *
 * Console scripts get `#!/usr/bin/python3.14`, records of local paths are dropped, and the
 * result is checked for this machine's paths.
 */
export async function installDependencies(
	options: InstallDependenciesOptions,
): Promise<InstalledDependencies> {
	const { slug, uv, env } = options;
	const project = resolve(options.project);
	const projectCopy = resolve(options.projectCopy ?? options.project);
	const target = resolve(options.target);
	const projectInVm = options.projectInVm ?? RUNTIME_ROOT;
	const scratch = await mkdtemp(join(tmpdir(), "neon-python-install-"));
	try {
		const workspaceRoot = (
			await uvOrFail(slug, uv, ["workspace", "dir"], project, env)
		).trim();
		const name = await projectName(slug, uv, project, env);

		const exportArgs = [
			"export",
			"--package",
			name,
			"--locked",
			"--no-dev",
			// Groups in [tool.uv] default-groups (test, lint) aren't the function's either.
			"--no-default-groups",
			"--no-editable",
			"--format",
			"requirements-txt",
			"--no-header",
		];
		// The same export with the project included says whether uv treats it as a package:
		// only then does it list the project's own directory.
		const withProject = await uvOrFail(
			slug,
			uv,
			exportArgs,
			workspaceRoot,
			env,
		);
		// uv prints physical paths, so symlinks (macOS's /var -> /private/var, a linked
		// checkout) have to be resolved on both sides before comparing.
		const realProject = await realpath(project);
		let packaged = false;
		for (const line of withProject.split("\n").map((raw) => raw.trim())) {
			if (line !== "." && !line.startsWith("./")) continue;
			const listed = await realpath(resolve(workspaceRoot, line)).catch(
				() => undefined,
			);
			if (listed === realProject) packaged = true;
		}
		const requirements = join(scratch, "requirements.txt");
		await uvOrFail(
			slug,
			uv,
			[...exportArgs, "--no-emit-project", "--output-file", requirements],
			workspaceRoot,
			env,
		);

		await mkdir(target, { recursive: true });
		const withPython = options.python ? ["--python", options.python] : [];
		await pipInstall(
			slug,
			uv,
			[...withPython, "-r", requirements],
			target,
			workspaceRoot,
			env,
		);

		let packagedResult: InstalledDependencies["packaged"];
		if (packaged) {
			packagedResult = await installProjectMetadata({
				slug,
				uv,
				name,
				project: projectCopy,
				projectInVm,
				target,
				scratch,
				workspaceRoot,
				env,
				withPython,
			});
		}

		const distributions = await checkInstalledWheels(slug, target, name);
		await writeConsoleScripts(target);
		await rewriteConsoleScripts(join(target, "bin"), options.python);
		await removeLocalPathRecords(target);
		await assertNoBuildMachinePaths(slug, target, [
			workspaceRoot,
			project,
			projectCopy,
			target,
			scratch,
			homedir(),
		]);
		return {
			workspaceRoot,
			name,
			distributions,
			...(packagedResult ? { packaged: packagedResult } : {}),
		};
	} finally {
		await rm(scratch, { recursive: true, force: true });
	}
}

/**
 * The project's name: `[project] name` in its pyproject.toml. `uv version` is only asked
 * when that can't be read, because it refuses a project whose version is dynamic, which
 * uv itself locks and installs without trouble.
 */
async function projectName(
	slug: string,
	uv: string,
	project: string,
	env: NodeJS.ProcessEnv | undefined,
): Promise<string> {
	const pyproject = join(project, "pyproject.toml");
	const declared = pyprojectName(
		await readFile(pyproject, "utf8").catch(() => ""),
	);
	if (declared !== undefined) return declared;
	const versionJson = await uvOrFail(
		slug,
		uv,
		["version", "--output-format", "json"],
		project,
		env,
	);
	const name = (JSON.parse(versionJson) as { package_name?: string })
		.package_name;
	if (name === undefined) {
		throw new PlatformError(
			ErrorCode.InvalidConfig,
			`Function "${slug}": uv couldn't read the project name from ${pyproject}.`,
		);
	}
	return name;
}

/**
 * `name` in the `[project]` table of a pyproject.toml, when it is written the usual way:
 * `name = "..."` (or with single quotes) on its own line under `[project]`. Anything else
 * returns undefined, and the caller asks uv.
 */
export function pyprojectName(text: string): string | undefined {
	let inProject = false;
	for (const raw of text.split(/\r?\n/)) {
		const line = raw.trim();
		if (line.startsWith("[")) {
			inProject = /^\[\s*project\s*\]\s*(#.*)?$/.test(line);
			continue;
		}
		if (!inProject) continue;
		const match = /^name\s*=\s*(?:"([^"\\]+)"|'([^']+)')\s*(#.*)?$/.exec(
			line,
		);
		if (match) return match[1] ?? match[2];
	}
	return undefined;
}

async function pipInstall(
	slug: string,
	uv: string,
	what: string[],
	target: string,
	cwd: string,
	env: NodeJS.ProcessEnv | undefined,
): Promise<void> {
	const result = await runUv(
		uv,
		[
			"pip",
			"install",
			"--target",
			target,
			"--python-platform",
			TARGET_PYTHON_PLATFORM,
			"--python-version",
			TARGET_PYTHON_VERSION,
			"--no-deps",
			// Copies, not links into uv's cache: later steps rewrite some of these files.
			"--link-mode",
			"copy",
			...what,
		],
		cwd,
		env,
	);
	if (result.code === 0) return;
	const output = uvFailureOutput(result);
	const hints = Object.entries(KNOWN_REPLACEMENTS)
		.filter(([name]) => mentionsPackage(output, name))
		.map(
			([name, replacement]) =>
				`${name} can't be built for Linux arm64 here. Use ${replacement} instead.`,
		);
	if (
		/The built wheel \S+ is not compatible|has no wheels with a matching platform tag/.test(
			output,
		)
	) {
		hints.push(WHEEL_HINT);
	}
	throw new PlatformError(
		ErrorCode.InvalidConfig,
		[
			`Function "${slug}": installing its dependencies for Linux arm64 and Python ${TARGET_PYTHON_VERSION} failed.`,
			output,
			...(hints.length > 0 ? ["", ...hints] : []),
		].join("\n"),
	);
}

/**
 * Install a packaged project's metadata and entry points, and a `.pth` naming its source
 * root in the VM, the way `uv sync` installs a project as editable.
 */
async function installProjectMetadata(args: {
	slug: string;
	uv: string;
	name: string;
	project: string;
	projectInVm: string;
	target: string;
	scratch: string;
	workspaceRoot: string;
	env: NodeJS.ProcessEnv | undefined;
	withPython: string[];
}): Promise<{ pth: string; sourceRoot: string }> {
	const { slug, project, target } = args;
	const built = join(args.scratch, "project");
	// Built from a throwaway copy: a backend such as setuptools writes build/ and *.egg-info
	// into the tree it builds, which would otherwise ship in the bundle.
	const buildable = join(args.scratch, "source");
	await cp(project, buildable, {
		recursive: true,
		filter: (path) =>
			!relative(project, path)
				.split(sep)
				.some((segment) => SKIPPED_DIRECTORIES.has(segment)),
	});
	// `--no-sources`: a copy of a workspace member is outside the workspace, so uv would
	// refuse its `{ workspace = true }` sources. With `--no-deps` they decide nothing.
	await pipInstall(
		slug,
		args.uv,
		[...args.withPython, "--no-sources", buildable],
		built,
		args.workspaceRoot,
		args.env,
	);

	const entries = await readdir(built, { withFileTypes: true });
	const distInfo = entries.find(
		(entry) => entry.isDirectory() && entry.name.endsWith(".dist-info"),
	);
	if (distInfo === undefined) {
		throw new PlatformError(
			ErrorCode.InternalError,
			`Function "${slug}": building the project ${args.name} produced no metadata.`,
		);
	}
	// What the wheel would have put at the top of site-packages, other than metadata and
	// scripts, is the project's own code. It isn't copied; the .pth points at the source.
	const topLevel = entries
		.filter(
			(entry) =>
				entry !== distInfo &&
				entry.name !== "bin" &&
				entry.name !== "Scripts" &&
				!entry.name.endsWith(".data") &&
				entry.name !== "__pycache__",
		)
		.map((entry) => entry.name.replace(/\.py$/, ""));
	const sourceRoot = await locateSourceRoot(slug, project, topLevel);

	await cp(join(built, distInfo.name), join(target, distInfo.name), {
		recursive: true,
	});
	for (const scripts of ["bin", "Scripts"]) {
		if (entries.some((entry) => entry.name === scripts)) {
			await cp(join(built, scripts), join(target, scripts), {
				recursive: true,
			});
		}
	}
	const relativeRoot = relative(project, sourceRoot).split(sep).join("/");
	const inVm =
		relativeRoot === ""
			? args.projectInVm
			: posix.join(args.projectInVm, relativeRoot);
	const pth = join(
		target,
		`${normalizeName(args.name).replace(/-/g, "_")}.pth`,
	);
	await writeFile(pth, `${inVm}\n`);
	return { pth, sourceRoot: inVm };
}

/**
 * The directory in the project that holds its top-level packages or modules: the project
 * directory itself for a flat layout, `src/` for the src layout, or wherever they are.
 */
async function locateSourceRoot(
	slug: string,
	project: string,
	topLevel: string[],
): Promise<string> {
	if (topLevel.length === 0) return project;
	const isThere = async (dir: string) => {
		for (const name of topLevel) {
			const asPackage = await stat(join(dir, name)).catch(() => null);
			const asModule = await stat(join(dir, `${name}.py`)).catch(
				() => null,
			);
			if (asPackage?.isDirectory() || asModule?.isFile()) return true;
		}
		return false;
	};
	for (const candidate of [project, join(project, "src")]) {
		if (await isThere(candidate)) return candidate;
	}
	// Anything else a build backend can be configured with: a breadth-first search, close in.
	let level = [project];
	for (let depth = 0; depth < 3; depth++) {
		const next: string[] = [];
		for (const dir of level) {
			for (const entry of await readdir(dir, { withFileTypes: true })) {
				if (!entry.isDirectory() || SKIPPED_DIRECTORIES.has(entry.name))
					continue;
				const child = join(dir, entry.name);
				if (await isThere(child)) return child;
				next.push(child);
			}
		}
		level = next;
	}
	throw new PlatformError(
		ErrorCode.InvalidConfig,
		`Function "${slug}": the project is a package, but its code (${topLevel.join(", ")}) isn't in ${project}, so the deployed function couldn't import it.`,
	);
}

const SKIPPED_DIRECTORIES = new Set([
	".git",
	".venv",
	"node_modules",
	"__pycache__",
	".neon",
]);

/**
 * Check that every distribution in `target` is a Linux arm64 wheel or pure Python, and
 * describe them. All problems are reported at once.
 */
export async function checkInstalledWheels(
	slug: string,
	target: string,
	projectName?: string,
): Promise<InstalledDistribution[]> {
	const distributions: InstalledDistribution[] = [];
	const problems: string[] = [];
	for (const entry of await readdir(target, { withFileTypes: true })) {
		if (!entry.isDirectory() || !entry.name.endsWith(".dist-info"))
			continue;
		const dir = join(target, entry.name);
		const metadata = await readFile(join(dir, "METADATA"), "utf8").catch(
			() => "",
		);
		const wheel = await readFile(join(dir, "WHEEL"), "utf8").catch(
			() => "",
		);
		const name =
			header(metadata, "Name") ??
			entry.name.replace(/-[^-]*\.dist-info$/, "");
		const version = header(metadata, "Version") ?? "";
		const tags = headers(wheel, "Tag");
		const built =
			(await stat(join(dir, "uv_build.json")).catch(() => null)) !== null;
		const isProject =
			projectName !== undefined &&
			normalizeName(name) === normalizeName(projectName);
		// The project's own metadata is checked like any wheel, but it isn't a dependency.
		if (!isProject) distributions.push({ name, version, built, tags });

		if (tags.some(isRuntimeCompatibleTag)) continue;
		const replacement = KNOWN_REPLACEMENTS[normalizeName(name)];
		const described = `${name} ${version}`.trim();
		problems.push(
			[
				isProject
					? `- The project ${described} builds native code (${tags.join(", ") || "no tag"}). Move it into a separate dependency.`
					: built
						? `- ${described} was built from source on this machine (${tags.join(", ") || "no tag"}).`
						: `- ${described} has an incompatible wheel (${tags.join(", ") || "no tag"}).`,
				replacement === undefined
					? undefined
					: `  Use ${replacement} instead.`,
			]
				.filter((line) => line !== undefined)
				.join("\n"),
		);
	}
	if (problems.length > 0) {
		throw new PlatformError(
			ErrorCode.InvalidConfig,
			[
				`Function "${slug}" requires pure Python or manylinux wheels for Linux arm64 (aarch64) and Python ${TARGET_PYTHON_VERSION}.`,
				...problems,
				"",
				WHEEL_HINT,
			].join("\n"),
		);
	}
	return distributions.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * A tag the runtime can load: pure Python (`any`), or a manylinux build for arm64. A plain
 * `linux_aarch64` tag means it was built on some machine against that machine's libraries.
 */
function isRuntimeCompatibleTag(tag: string): boolean {
	const platforms = tag.split("-").at(-1)?.split(".") ?? [];
	return platforms.some(
		(platform) =>
			platform === "any" || /^manylinux[0-9_]*_aarch64$/.test(platform),
	);
}

/**
 * Write every installed package's console scripts into `bin/` as the runtime runs them: a
 * Python file with `#!/usr/bin/python3.14` that calls the entry point, the script pip and uv
 * write. They come from each `*.dist-info/entry_points.txt` rather than from what uv wrote,
 * because uv writes them for this machine: on Windows, `.exe` launchers, possibly under
 * `Scripts/`, that Linux can't run. A `Scripts/` directory's other files (scripts a wheel
 * ships as data) move into `bin/`, where {@link rewriteConsoleScripts} fixes their shebangs.
 */
export async function writeConsoleScripts(target: string): Promise<string[]> {
	const bin = join(target, "bin");
	const windowsScripts = join(target, "Scripts");
	const launchers = /(\.exe|-script\.pyw?)$/i;
	for (const entry of await readdir(windowsScripts, {
		withFileTypes: true,
	}).catch(() => [])) {
		if (!entry.isFile() || launchers.test(entry.name)) continue;
		await mkdir(bin, { recursive: true });
		await rename(join(windowsScripts, entry.name), join(bin, entry.name));
	}
	await rm(windowsScripts, { recursive: true, force: true });

	const written: string[] = [];
	for (const entry of await readdir(target, { withFileTypes: true })) {
		if (!entry.isDirectory() || !entry.name.endsWith(".dist-info"))
			continue;
		const text = await readFile(
			join(target, entry.name, "entry_points.txt"),
			"utf8",
		).catch(() => undefined);
		if (text === undefined) continue;
		for (const script of consoleScripts(text)) {
			// The name becomes a file in bin/, so one that would leave it is skipped.
			if (/[\\/]/.test(script.name) || /^\.\.?$/.test(script.name))
				continue;
			await mkdir(bin, { recursive: true });
			for (const leftover of [
				`${script.name}.exe`,
				`${script.name}-script.py`,
				`${script.name}-script.pyw`,
			]) {
				await rm(join(bin, leftover), { force: true });
			}
			const path = join(bin, script.name);
			// A new file rather than an edit in place, in case uv linked it to another copy.
			await rm(path, { force: true });
			await writeFile(path, consoleScriptSource(script), { mode: 0o755 });
			// writeFile's mode is masked by the umask; the bundle records this one.
			await chmod(path, 0o755);
			written.push(script.name);
		}
	}
	return written.sort();
}

type ConsoleScript = { name: string; module: string; attr: string };

/** The `[console_scripts]` and `[gui_scripts]` entries of an `entry_points.txt`. */
export function consoleScripts(text: string): ConsoleScript[] {
	const scripts: ConsoleScript[] = [];
	let section = "";
	for (const raw of text.split(/\r?\n/)) {
		const line = raw.trim();
		if (line === "" || line.startsWith("#") || line.startsWith(";"))
			continue;
		const header = /^\[(.+)\]$/.exec(line);
		if (header) {
			section = header[1]?.trim() ?? "";
			continue;
		}
		if (section !== "console_scripts" && section !== "gui_scripts")
			continue;
		const match =
			/^([^=\s][^=]*?)\s*=\s*([\w.]+)\s*:\s*([\w.]+)\s*(\[.*\])?$/.exec(
				line,
			);
		if (!match?.[1] || !match[2] || !match[3]) continue;
		scripts.push({ name: match[1], module: match[2], attr: match[3] });
	}
	return scripts;
}

function consoleScriptSource({ module, attr }: ConsoleScript): string {
	const [head = attr] = attr.split(".");
	return [
		`#!${RUNTIME_PYTHON}`,
		"# -*- coding: utf-8 -*-",
		"import sys",
		`from ${module} import ${head}`,
		'if __name__ == "__main__":',
		'    if sys.argv[0].endswith("-script.pyw"):',
		"        sys.argv[0] = sys.argv[0][:-11]",
		'    elif sys.argv[0].endswith(".exe"):',
		"        sys.argv[0] = sys.argv[0][:-4]",
		`    sys.exit(${attr}())`,
		"",
	].join("\n");
}

/** An interpreter's file name: python, python3.14, pythonw.exe and the like. */
const PYTHON_NAME = /^pythonw?[0-9.]*t?(\.exe)?$/i;

/**
 * What a script's header says to run it with, when that is Python: the interpreter's
 * flags, and how many lines the header takes. Undefined for anything else.
 *
 * `python`, the interpreter the CLI passed to uv, is recognised by its directory, which
 * can hold spaces with or without quotes (uv doesn't quote a Windows path). Other Python
 * shebangs (`#!python`, `#!/usr/bin/env python3`, a quoted path) are read word by word,
 * and the `/bin/sh` exec form installers use for a path a shebang can't hold, as shell
 * words.
 */
function pythonHeader(
	lines: readonly string[],
	python: string | undefined,
): { flags: string[]; lines: number } | undefined {
	const command = (lines[0] ?? "").replace(/^#!\s*/, "").trimEnd();
	const exec = lines[1]?.trimEnd() ?? "";
	if (command === "/bin/sh" && exec.startsWith("'''exec' ")) {
		const parts = shellWords(exec);
		const run = parts?.indexOf("$0") ?? -1;
		if (parts?.[0] !== "exec" || run < 2 || parts[run + 1] !== "$@")
			return undefined;
		if (!PYTHON_NAME.test(win32.basename(parts[1] ?? ""))) return undefined;
		return {
			flags: parts.slice(2, run),
			lines: lines[2]?.trim() === "' '''" ? 3 : 2,
		};
	}
	const known =
		python === undefined ? undefined : afterKnown(command, python);
	if (known !== undefined) return { flags: words(known), lines: 1 };
	let [interpreter, rest] = splitWord(command);
	if (/^env(\.exe)?$/i.test(win32.basename(interpreter))) {
		[interpreter, rest] = splitWord(rest.replace(/^-S\s+/, ""));
	}
	return PYTHON_NAME.test(win32.basename(interpreter))
		? { flags: words(rest), lines: 1 }
		: undefined;
}

/**
 * What follows an interpreter in `python`'s directory at the start of `command`, or
 * undefined when `command` doesn't start with one.
 */
function afterKnown(command: string, python: string): string | undefined {
	const windows = /^[A-Za-z]:[\\/]/.test(python);
	const dir = windows ? win32.dirname(python) : posix.dirname(python);
	for (const spelling of spellings(dir)) {
		for (const quote of ['"', ""]) {
			const prefix = `${quote}${spelling}`;
			if (!command.startsWith(prefix)) continue;
			const name = /^[\\/]([^\s"\\/]+)(.*)$/.exec(
				command.slice(prefix.length),
			);
			if (!name || !PYTHON_NAME.test(name[1] ?? "")) continue;
			let rest = name[2] ?? "";
			if (quote) {
				if (!rest.startsWith(quote)) continue;
				rest = rest.slice(quote.length);
			}
			if (rest === "" || /^\s/.test(rest)) return rest;
		}
	}
	return undefined;
}

const words = (text: string): string[] =>
	text.split(/\s+/).filter((word) => word !== "");

/** The first word of `text`, quoted or not, and what follows it. */
function splitWord(text: string): [string, string] {
	const match = /^(?:"([^"]*)"|'([^']*)'|(\S+))\s*(.*)$/.exec(text);
	return match
		? [match[1] ?? match[2] ?? match[3] ?? "", match[4] ?? ""]
		: ["", ""];
}

/** A line split into POSIX shell words, with quotes and backslashes removed. */
function shellWords(line: string): string[] | undefined {
	const result: string[] = [];
	let word: string | undefined;
	for (let i = 0; i < line.length; i++) {
		const c = line[i] ?? "";
		if (c === "'") {
			const end = line.indexOf("'", i + 1);
			if (end === -1) return undefined;
			word = (word ?? "") + line.slice(i + 1, end);
			i = end;
		} else if (c === '"') {
			let value = "";
			let j = i + 1;
			for (; j < line.length && line[j] !== '"'; j++) {
				if (line[j] === "\\" && j + 1 < line.length) j++;
				value += line[j];
			}
			if (j >= line.length) return undefined;
			word = (word ?? "") + value;
			i = j;
		} else if (c === "\\" && i + 1 < line.length) {
			word = (word ?? "") + line[++i];
		} else if (/\s/.test(c)) {
			if (word !== undefined) result.push(word);
			word = undefined;
		} else {
			word = (word ?? "") + c;
		}
	}
	if (word !== undefined) result.push(word);
	return result;
}

/**
 * The runtime's header for a script with these interpreter flags. Linux passes everything
 * after a shebang's interpreter as one argument, so more than one flag goes through the
 * same `/bin/sh` exec form installers use.
 */
function runtimeHeader(flags: readonly string[]): string {
	if (flags.length === 0) return `#!${RUNTIME_PYTHON}`;
	if (flags.length === 1) return `#!${RUNTIME_PYTHON} ${flags[0]}`;
	const quoted = flags.map((flag) =>
		/^[\w@%+=:,./-]+$/.test(flag)
			? flag
			: `'${flag.replace(/'/g, "'\\''")}'`,
	);
	return [
		"#!/bin/sh",
		`'''exec' ${RUNTIME_PYTHON} ${quoted.join(" ")} "$0" "$@"`,
		"' '''",
	].join("\n");
}

/**
 * Point console scripts at the runtime's interpreter. `uv pip install --target` writes this
 * machine's Python, `python`, into each script's shebang, often under the developer's home
 * directory. Only the header changes: the rest of the file is kept byte for byte.
 */
export async function rewriteConsoleScripts(
	bin: string,
	python?: string,
): Promise<string[]> {
	const entries = await readdir(bin, { withFileTypes: true }).catch(() => []);
	const rewritten: string[] = [];
	for (const entry of entries) {
		if (!entry.isFile()) continue;
		const path = join(bin, entry.name);
		const contents = await readFile(path);
		if (contents.subarray(0, 2).toString("latin1") !== "#!") continue;
		// The first three lines, each with the offset of the newline that ends it.
		const ends: number[] = [];
		for (let at = 0; ends.length < 3; ) {
			const end = contents.indexOf(0x0a, at);
			ends.push(end === -1 ? contents.length : end);
			if (end === -1) break;
			at = end + 1;
		}
		const lines = ends.map((end, index) =>
			contents
				.subarray(index === 0 ? 0 : (ends[index - 1] ?? 0) + 1, end)
				.toString("utf8"),
		);
		const header = pythonHeader(lines, python);
		if (header === undefined) continue;
		const body = contents.subarray(
			ends[header.lines - 1] ?? contents.length,
		);
		const mode = (await stat(path)).mode;
		// A new file rather than an edit in place, in case it is linked to another copy.
		await rm(path);
		await writeFile(
			path,
			Buffer.concat([Buffer.from(runtimeHeader(header.flags)), body]),
			{ mode },
		);
		await chmod(path, mode & 0o777);
		rewritten.push(entry.name);
	}
	return rewritten.sort();
}

/**
 * Drop `direct_url.json` records of installs from a local path: they hold this machine's
 * path, and nothing in the VM reads them.
 */
export async function removeLocalPathRecords(target: string): Promise<void> {
	for (const entry of await readdir(target, { withFileTypes: true })) {
		if (!entry.isDirectory() || !entry.name.endsWith(".dist-info"))
			continue;
		const record = join(target, entry.name, "direct_url.json");
		const text = await readFile(record, "utf8").catch(() => undefined);
		if (text === undefined) continue;
		const url = (JSON.parse(text) as { url?: string }).url ?? "";
		if (url.startsWith("file:")) await rm(record);
	}
}

/**
 * Fail if a file the installer writes still names a path on this machine. Checks scripts in
 * `bin/`, `.pth` files and install records; a package's own files, compiled programs in
 * `bin/` included, are as its author built them.
 */
export async function assertNoBuildMachinePaths(
	slug: string,
	target: string,
	paths: readonly string[],
): Promise<void> {
	// The runtime's own mount point, and the directories above it, are what the CLI writes
	// into the .pth on purpose; a build machine whose project happens to be there isn't
	// leaking anything.
	const runtimePath = (path: string) =>
		path === RUNTIME_ROOT || RUNTIME_ROOT.startsWith(`${path}/`);
	const needles = [
		...new Set(
			paths
				.filter((path) => path.length > 1 && !runtimePath(path))
				.flatMap(spellings),
		),
	]
		.sort((a, b) => b.length - a.length)
		.map((path) => ({ path, pattern: wholePathPattern(path) }));
	const files: string[] = [];
	const scripts = new Set<string>();
	for (const entry of await readdir(target, { withFileTypes: true })) {
		const path = join(target, entry.name);
		if (entry.isFile() && entry.name.endsWith(".pth")) files.push(path);
		if (entry.isDirectory() && entry.name.endsWith(".dist-info")) {
			for (const name of [
				"RECORD",
				"direct_url.json",
				"entry_points.txt",
			]) {
				files.push(join(path, name));
			}
		}
		if (entry.isDirectory() && entry.name === "bin") {
			for (const script of await readdir(path, { withFileTypes: true })) {
				if (script.isFile()) scripts.add(join(path, script.name));
			}
		}
	}
	const found: string[] = [];
	for (const file of [...files, ...scripts]) {
		const contents = await readFile(file).catch(() => undefined);
		if (contents === undefined) continue;
		// A compiled program in bin/ is copied as its author built it, and can name paths
		// from their machine (a Rust binary's /root/.cargo/...); only scripts are written.
		if (
			scripts.has(file) &&
			contents.subarray(0, 2).toString("latin1") !== "#!"
		)
			continue;
		// latin1 keeps one character per byte, so a UTF-8 path matches its own bytes.
		const text = contents.toString("latin1");
		const needle = needles.find(({ pattern }) => pattern.test(text));
		if (needle !== undefined) {
			found.push(`  ${relative(target, file)} contains ${needle.path}`);
		}
	}
	if (found.length > 0) {
		throw new PlatformError(
			ErrorCode.InternalError,
			[
				`Function "${slug}": the installed packages still refer to paths on this machine, which won't exist when it's deployed:`,
				...found,
			].join("\n"),
		);
	}
}

/**
 * Matches `path` written as a whole path: not the tail of a longer name before it, and
 * followed by a separator, a quote, whitespace, a comma or the end. A home directory of
 * `/root` must not match `pydantic/root_model.py` in a RECORD, nor `/app` match
 * `fastapi/applications.py`.
 */
function wholePathPattern(path: string): RegExp {
	const bytes = Buffer.from(path).toString("latin1");
	const escaped = bytes.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp(`(?<![\\w.-])${escaped}(?=[/\\\\"',;\\s]|$)`);
}

/** uv's error output without its progress lines, which say nothing about the failure. */
function uvFailureOutput(result: { stdout: string; stderr: string }): string {
	return `${result.stderr}\n${result.stdout}`
		.split("\n")
		.filter(
			(line) =>
				!/^\s*(Using (CPython|Python|PyPy)|Resolved \d|Prepared \d|Installed \d|Audited \d|Uninstalled \d|Building |Built |Downloading |Downloaded )/.test(
					line,
				),
		)
		.join("\n")
		.trim();
}

async function uvOrFail(
	slug: string,
	uv: string,
	args: string[],
	cwd: string,
	env: NodeJS.ProcessEnv | undefined,
): Promise<string> {
	const result = await runUv(uv, args, cwd, env);
	if (result.code === 0) return result.stdout;
	throw new PlatformError(
		ErrorCode.InvalidConfig,
		[
			`Function "${slug}": \`uv ${args.join(" ")}\` failed in ${cwd}:`,
			uvFailureOutput(result),
		].join("\n"),
	);
}

async function runUv(
	uv: string,
	args: string[],
	cwd: string,
	env: NodeJS.ProcessEnv | undefined,
) {
	try {
		return await runCommand(uv, args, { cwd, env });
	} catch (cause) {
		throw new PlatformError(
			ErrorCode.InternalError,
			`Couldn't run uv at ${uv}: ${cause instanceof Error ? cause.message : String(cause)}`,
			{ cause },
		);
	}
}

/**
 * The ways a path can be written into a file. A Windows path also appears with forward
 * slashes (in `file:` URLs and some records) and with either case of drive letter.
 */
export function spellings(path: string): string[] {
	if (!/^[A-Za-z]:[\\/]/.test(path)) return [path];
	const forward = path.replace(/\\/g, "/");
	return [path, forward].flatMap((written) => [
		written,
		`${written[0]?.toUpperCase()}${written.slice(1)}`,
		`${written[0]?.toLowerCase()}${written.slice(1)}`,
	]);
}

/** PEP 503 normalization: lowercase, with runs of `-`, `_` and `.` as one `-`. */
export function normalizeName(name: string): string {
	return name.toLowerCase().replace(/[-_.]+/g, "-");
}

function mentionsPackage(output: string, name: string): boolean {
	const pattern = name.replace(/-/g, "[-_.]");
	return new RegExp(
		`(^|[^a-z0-9_.-])${pattern}(==|[^a-z0-9_.-]|$)`,
		"i",
	).test(output);
}

function header(text: string, key: string): string | undefined {
	return headers(text, key)[0];
}

function headers(text: string, key: string): string[] {
	const prefix = `${key.toLowerCase()}:`;
	return text
		.split(/\r?\n/)
		.filter((line) => line.toLowerCase().startsWith(prefix))
		.map((line) => line.slice(prefix.length).trim());
}
