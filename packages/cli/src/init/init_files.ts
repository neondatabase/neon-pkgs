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
import { basename, dirname, join } from "node:path";
import { parse as parseJsonc } from "jsonc-parser";
import { mergeNeonConfigs } from "../config_edit.js";
import { gitignoreCovers } from "../context.js";
import { mergeEnvContent, readEnvFile } from "../env_file.js";
import { log } from "../log.js";
import { LOCKFILE_NAMES } from "../utils/package_manager.js";
import type { TemplateFile } from "./bootstrap.js";

/**
 * What `neon init` left in a directory that held nothing else, kept in the config directory so
 * `neon bootstrap .` can tell those files from anyone else's.
 */
type InitFiles = Record<string, string>;

/**
 * Everything init writes outside dot-directories. A file someone else adds while init runs is
 * not on this list, so it still stops bootstrap.
 */
const VISIBLE_INIT_FILES = new Set([
	"neon.ts",
	"hello.ts",
	"package.json",
	"pnpm-workspace.yaml",
	"skills-lock.json",
	"skills",
	"node_modules",
	...LOCKFILE_NAMES,
]);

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
			if (path === "node_modules") {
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

/** Returns whether the record was saved; without it, bootstrap treats the files as anyone's. */
export const recordInitFiles = (configDir: string, dir: string): boolean => {
	try {
		const path = recordPath(configDir, dir);
		const files = Object.entries(listFiles(dir)).filter(([file]) => {
			const [top = ""] = file.split("/");
			return top.startsWith(".") || VISIBLE_INIT_FILES.has(top);
		});
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, JSON.stringify(Object.fromEntries(files)), {
			mode: 0o600,
		});
		return true;
	} catch (error) {
		log.debug("Could not record the files init wrote: %s", error);
		return false;
	}
};

export const forgetInitFiles = (configDir: string, dir: string): void =>
	rmSync(recordPath(configDir, dir), { force: true });

/** Whether `dir` holds files, and every one is as init left it. */
export const holdsOnlyInitFiles = (configDir: string, dir: string): boolean => {
	let recorded: unknown;
	try {
		recorded = JSON.parse(readFileSync(recordPath(configDir, dir), "utf8"));
	} catch {
		// No record, or no directory: nothing here is known to come from init.
		return false;
	}
	if (!isRecord(recorded)) return false;
	const known = recorded;
	const files = Object.entries(listFiles(dir));
	return (
		files.length > 0 &&
		files.every(([path, state]) => known[path] === state)
	);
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
		const existing = join(dir, file.path);
		if (!isBlocked(dir, file.path)) return [file];
		if (
			file.kind === "file" &&
			lstatSync(existing, { throwIfNoEntry: false })?.isFile()
		) {
			const merged = mergeText(
				file.path,
				file.bytes.toString("utf8"),
				existing,
			);
			if (merged !== undefined) {
				return [{ ...file, bytes: Buffer.from(merged) }];
			}
		}
		// Agent setup: init installed the current version.
		return /^(?:\.|skills\/)/.test(file.path) ? [] : [file];
	});

/** Something init wrote is at `path`, or is a file or link where `path` needs a directory. */
const isBlocked = (dir: string, path: string): boolean => {
	if (lstatSync(join(dir, path), { throwIfNoEntry: false })) return true;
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
	const missing = existing
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(
			(entry) =>
				entry !== "" &&
				!lines.some((line) =>
					gitignoreCovers(line, entry.replace(/^\/|\/$/g, "")),
				),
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
		merged[key] = key in base ? mergeJson(base[key], value) : value;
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
