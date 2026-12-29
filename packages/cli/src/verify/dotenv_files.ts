import { type Dirent, existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readEnvFile } from "../env_file.js";

/** What a test setup such as Vite's `loadEnv` adds to `.env` and `.env.local`. */
export const readTestEnvFiles = (cwd: string): Record<string, string> =>
	Object.assign(
		{},
		...[".env.test", ".env.test.local"]
			.map((name) => join(cwd, name))
			.filter((path) => existsSync(path))
			.map(readEnvFile),
	);

/** The variables of each dotenv file of a project, which any tool below the checks can load. */
export const readDotenvFiles = (root: string): Record<string, string>[] =>
	dotenvFiles(root).flatMap((path) => {
		try {
			return [{ ...looseEntries(path), ...readEnvFile(path) }];
		} catch {
			return []; // The tests can't read it either.
		}
	});

const dotenvFiles = (directory: string): string[] => {
	let entries: Dirent[];
	try {
		entries = readdirSync(directory, { withFileTypes: true });
	} catch {
		return [];
	}
	return entries.flatMap((entry) => {
		const path = join(directory, entry.name);
		if (!entry.isDirectory()) {
			return /^\.env(?:\..+)?$/.test(entry.name) ? [path] : [];
		}
		return entry.name === "node_modules" ||
			entry.name.startsWith(".") ||
			// Another repository, such as a clone in a folder of clones.
			existsSync(join(path, ".git"))
			? []
			: dotenvFiles(path);
	});
};

/** Also takes `KEY: value` and names such as `my.key`, as dotenv does. */
const looseEntries = (path: string): Record<string, string> =>
	Object.fromEntries(
		[
			...readFileSync(path, "utf8").matchAll(
				/^[ \t]*(?:export[ \t]+)?([\w.-]+)(?:[ \t]*=|:[ \t])[ \t]*(.*)$/gm,
			),
		].map(([, key = "", value = ""]) => [key, value]),
	);
