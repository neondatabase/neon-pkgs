import { createHash } from "node:crypto";
import {
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { parse as parseJsonc } from "jsonc-parser";
import { mergeNeonConfigs } from "../config_edit.js";
import { gitignoreCovers } from "../context.js";
import { mergeEnvContent, readEnvFile } from "../env_file.js";
import { log } from "../log.js";
import { LOCKFILE_NAMES } from "../utils/package_manager.js";
import type { TemplateFile } from "./bootstrap.js";

/** The state of each file by path, as {@link listFiles} reads it. */
type InitFiles = Record<string, string>;

/** Files the given step of init writes. Anything else that appears meanwhile is someone else's. */
export const INIT_STEP_FILES = {
	tooling: (path: string) =>
		path.startsWith(".") ||
		path.startsWith("skills/") ||
		path === "skills-lock.json",
	link: (path: string) => /^\.(?:neon|gitignore|env|env\.local)$/.test(path),
	config: (path: string) =>
		/^(?:neon\.ts|hello\.ts|package\.json|pnpm-workspace\.yaml|node_modules|\.gitignore|\.pnp\..*|\.yarn\/.*)$/.test(
			path,
		) || LOCKFILE_NAMES.includes(path),
};

const listFiles = (dir: string): InitFiles => {
	const files: InitFiles = {};
	const walk = (relative: string): void => {
		const entries = readdirSync(join(dir, relative), {
			withFileTypes: true,
		});
		if (entries.length === 0 && relative !== "") {
			files[relative] = "empty directory";
		}
		for (const entry of entries) {
			const path =
				relative === "" ? entry.name : `${relative}/${entry.name}`;
			if (path === ".git") continue;
			if (path === "node_modules" && entry.isDirectory()) {
				files[path] = "installed";
			} else if (entry.isDirectory()) {
				walk(path);
			} else if (entry.isSymbolicLink()) {
				files[path] = `link to ${readlinkSync(join(dir, path))}`;
			} else {
				files[path] = createHash("sha256")
					.update(readFileSync(join(dir, path)))
					.digest("hex");
			}
		}
	};
	walk("");
	return files;
};

const recordPath = (configDir: string, dir: string): string =>
	join(
		configDir,
		"init",
		`${createHash("sha256").update(realpathSync(dir)).digest("hex")}.json`,
	);

/**
 * Keeps, in the config directory, what init wrote to a directory that held nothing else, so
 * `neon bootstrap .` can tell those files from anyone else's.
 */
export class InitFileRecorder {
	readonly #files: InitFiles;

	/** `dir` is empty or passes {@link holdsOnlyInitFiles}. */
	constructor(
		readonly configDir: string,
		readonly dir: string,
	) {
		this.#files = readRecord(configDir, dir) ?? {};
	}

	/** Runs one step of init and claims the files it wrote, also when it fails. */
	async during<T>(
		writes: (path: string) => boolean,
		step: () => Promise<T>,
	): Promise<T> {
		const before = listFiles(this.dir);
		try {
			return await step();
		} finally {
			const after = listFiles(this.dir);
			for (const [path, state] of Object.entries(after)) {
				const wasOurs =
					before[path] === undefined ||
					before[path] === this.#files[path];
				if (before[path] !== state && wasOurs && writes(path)) {
					this.#files[path] = state;
				}
			}
		}
	}

	/** Returns whether bootstrap will continue in the directory. */
	save(): boolean {
		try {
			const path = recordPath(this.configDir, this.dir);
			mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
			writeFileSync(path, JSON.stringify(this.#files), { mode: 0o600 });
		} catch (error) {
			log.debug("Could not record the files init wrote: %s", error);
			return false;
		}
		return (
			Object.keys(listFiles(this.dir)).length === 0 ||
			holdsOnlyInitFiles(this.configDir, this.dir)
		);
	}
}

const readRecord = (configDir: string, dir: string): InitFiles | undefined => {
	try {
		const record: unknown = JSON.parse(
			readFileSync(recordPath(configDir, dir), "utf8"),
		);
		return isRecord(record)
			? Object.fromEntries(
					Object.entries(record).map(([path, state]) => [
						path,
						String(state),
					]),
				)
			: undefined;
	} catch {
		// No record, or no directory: nothing here is known to come from init.
		return undefined;
	}
};

export const forgetInitFiles = (configDir: string, dir: string): void =>
	rmSync(recordPath(configDir, dir), { force: true });

/** Whether `dir` holds files, and every one is as init left it. */
export const holdsOnlyInitFiles = (configDir: string, dir: string): boolean => {
	const recorded = readRecord(configDir, dir);
	if (recorded === undefined) return false;
	const files = Object.entries(listFiles(dir));
	return (
		files.length > 0 &&
		files.every(([path, state]) => recorded[path] === state)
	);
};

/**
 * The files in `dir` that init did not write or that changed since. Nothing when no file there
 * is known to come from init.
 */
export const filesBesidesInit = (
	configDir: string,
	dir: string,
): string[] | undefined => {
	const recorded = readRecord(configDir, dir);
	if (recorded === undefined) return undefined;
	const files = Object.entries(listFiles(dir));
	return files.some(([path]) => recorded[path] !== undefined)
		? files
				.filter(([path, state]) => recorded[path] !== state)
				.map(([path]) => path)
		: undefined;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The template's files with what init wrote merged in. `dir` must pass
 * {@link holdsOnlyInitFiles}. Nothing is written here, so a conflict leaves `dir` as it was.
 */
export const mergeWithInitFiles = (
	dir: string,
	files: readonly TemplateFile[],
): TemplateFile[] =>
	files.flatMap((file) => {
		const path = file.path.split(sep).join("/");
		const existing = join(dir, path);
		if (!existing.startsWith(dir + sep)) {
			throw new Error("The template has a file outside its directory.");
		}
		// Writing below or onto a link would change the file it leads to.
		if (hasLinkedParent(dir, path)) return [];
		const stat = lstatSync(existing, { throwIfNoEntry: false });
		if (!stat) return [file];
		if (!stat.isFile() || file.kind !== "file") return [];
		const merged = mergeText(path, file.bytes.toString("utf8"), existing);
		if (merged !== undefined) {
			return [{ ...file, bytes: Buffer.from(merged) }];
		}
		// Agent setup: init installed the current version.
		return /^(?:\.|skills\/)/.test(path) ? [] : [file];
	});

const hasLinkedParent = (dir: string, path: string): boolean => {
	for (let parent = dirname(path); parent !== "."; parent = dirname(parent)) {
		const stat = lstatSync(join(dir, parent), { throwIfNoEntry: false });
		if (stat && !stat.isDirectory()) return true;
	}
	return false;
};

const mergeText = (
	path: string,
	template: string,
	existingPath: string,
): string | undefined => {
	const name = basename(path);
	const existing = readFileSync(existingPath, "utf8");
	if (path === "neon.ts") return mergeNeonConfigs(template, existing);
	if (name === ".gitignore") return mergeGitignore(template, existing);
	if (/^\.env(?:\.|$)/.test(name)) {
		return mergeEnvContent(template, readEnvFile(existingPath)).content;
	}
	if (name.endsWith(".json")) return mergeJsonText(path, template, existing);
	return undefined;
};

const mergeGitignore = (template: string, existing: string): string => {
	const lines = template.split(/\r?\n/).map((line) => line.trim());
	// The last matching line decides, so appending also undoes a negation.
	const negates = lines.some((line) => line.startsWith("!"));
	const covers = (line: string, entry: string): boolean =>
		gitignoreCovers(line, entry) &&
		(!line.endsWith("/") || entry === "node_modules");
	const missing = existing
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(
			(entry) =>
				entry !== "" &&
				(negates ||
					!lines.some((line) =>
						covers(line, entry.replace(/^\/|\/$/g, "")),
					)),
		);
	if (missing.length === 0) return template;
	const separator = template === "" || template.endsWith("\n") ? "" : "\n";
	return `${template}${separator}${missing.join("\n")}\n`;
};

const DEPENDENCY_SECTIONS = [
	"dependencies",
	"devDependencies",
	"peerDependencies",
	"optionalDependencies",
];

const mergeJsonText = (
	path: string,
	template: string,
	existing: string,
): string => {
	const base: unknown = parseJsonc(template);
	const added: unknown = parseJsonc(existing);
	const merged = mergeJson(
		base,
		path === "package.json" ? withoutDeclared(added, base) : added,
	);
	if (JSON.stringify(merged) === JSON.stringify(base)) return template;
	const indent = /\n([ \t]+)/.exec(template)?.[1] ?? "  ";
	return `${JSON.stringify(merged, null, indent)}\n`;
};

/** The template wins where both set a value. */
const mergeJson = (base: unknown, added: unknown): unknown => {
	if (!isRecord(base) || !isRecord(added)) return base;
	const merged = { ...base };
	for (const [key, value] of Object.entries(added)) {
		merged[key] = Object.keys(base).includes(key)
			? mergeJson(base[key], value)
			: value;
	}
	return merged;
};

/** A package the template declares in one section must not come back in another one. */
const withoutDeclared = (added: unknown, template: unknown): unknown => {
	if (!isRecord(added) || !isRecord(template)) return added;
	const declared = new Set(
		DEPENDENCY_SECTIONS.flatMap((section) =>
			Object.keys(template[section] ?? {}),
		),
	);
	return Object.fromEntries(
		Object.entries(added).flatMap(([key, value]) => {
			if (!DEPENDENCY_SECTIONS.includes(key) || !isRecord(value)) {
				return [[key, value]];
			}
			const missing = Object.entries(value).filter(
				([name]) => !declared.has(name),
			);
			return missing.length === 0
				? []
				: [[key, Object.fromEntries(missing)]];
		}),
	);
};
