import { type Dirent, existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { readEnvFile } from "../env_file.js";

type Variables = Record<string, string>;

/** What a test setup such as Vite's `loadEnv` adds to `.env` and `.env.local`. */
export const readTestEnvFiles = (cwd: string): Variables =>
	Object.assign(
		{},
		...[".env.test", ".env.test.local"]
			.map((name) => join(cwd, name))
			.filter((path) => existsSync(path))
			.map(readEnvFile),
	);

/**
 * What a tool below the checks can load from the dotenv files of a project: each file on its own,
 * and those of a directory together, for each mode that has a file, such as `production`.
 * `listed` are files with any name.
 */
export const dotenvLoads = (
	root: string,
	listed: readonly string[] = [],
): Variables[] => {
	const directories = new Map<string, Map<string, Variables>>();
	for (const path of new Set([...dotenvFiles(root), ...listed])) {
		const variables = read(path);
		if (variables === undefined) continue;
		const files = directories.get(dirname(path)) ?? new Map();
		directories.set(dirname(path), files.set(basename(path), variables));
	}
	return [...directories.values()].flatMap((files) => [
		...files.values(),
		...(files.size > 1 ? together(files) : []),
	]);
};

const together = (files: Map<string, Variables>): Variables[] => {
	const modes = new Set(
		[...files.keys()].map(
			(name) => /^\.env\.(.+?)(?:\.local)?$/.exec(name)?.[1] ?? "",
		),
	);
	return [...modes].flatMap((mode) =>
		[
			// As Vite, and as Next.js, which leaves .env.local out in tests. The last one wins.
			["", ".local", `.${mode}`, `.${mode}.local`],
			mode === "test"
				? ["", `.${mode}`, `.${mode}.local`]
				: ["", `.${mode}`, ".local", `.${mode}.local`],
		].map((suffixes) =>
			Object.assign(
				{},
				...suffixes.map((suffix) => files.get(`.env${suffix}`)),
			),
		),
	);
};

const read = (path: string): Variables | undefined => {
	try {
		return { ...looseEntries(path), ...readEnvFile(path) };
	} catch {
		return undefined; // The tests can't read it either.
	}
};

const dotenvFiles = (directory: string): string[] => {
	let entries: Dirent[];
	try {
		entries = readdirSync(directory, { withFileTypes: true });
	} catch {
		return [];
	}
	return entries.flatMap((entry) => {
		const path = join(directory, entry.name);
		if (!entry.isDirectory()) return isDotenvFile(entry.name) ? [path] : [];
		return entry.name === "node_modules" ||
			entry.name === ".git" ||
			// Another repository, such as a clone in a folder of clones.
			existsSync(join(path, ".git"))
			? []
			: dotenvFiles(path);
	});
};

/** Such as `.env.test` or `app.env`, but not one that only documents the names. */
const isDotenvFile = (name: string): boolean =>
	/^\.env(?:[._-].+)?$|\.env$/.test(name) &&
	!/[._-](?:example|sample|template)$/.test(name);

/** Also takes `KEY: value` and names such as `my.key`, as dotenv does. */
const looseEntries = (path: string): Variables =>
	Object.fromEntries(
		[
			...readFileSync(path, "utf8").matchAll(
				/^[ \t]*(?:export[ \t]+)?([\w.-]+)(?:[ \t]*=|:[ \t])[ \t]*(.*)$/gm,
			),
		].map(([, key = "", value = ""]) => [key, value]),
	);
