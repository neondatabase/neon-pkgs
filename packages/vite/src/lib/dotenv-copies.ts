import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { loadEnv } from "vite";

type Variables = Record<string, string>;

/**
 * TanStack Start and Nitro copy the dotenv files into `process.env`, where a copy looks like a
 * variable of the shell: it would win over a file that changed since, and hide that the shell
 * lacks it. These are the copies that are there now. All plugins share them, as they share the
 * environment.
 */
const copies = new Map<string, string>();

/** `process.env` without the copies. */
export const shellEnvironment = (): NodeJS.ProcessEnv =>
	Object.fromEntries(
		Object.entries(process.env).filter(
			([name, value]) => copies.get(name) !== value,
		),
	);

/** Returns what it removed. */
export function removeCopies(): Variables {
	const removed: Variables = {};
	for (const [name, value] of copies) {
		if (process.env[name] !== value) continue;
		removed[name] = value;
		delete process.env[name];
	}
	copies.clear();
	return removed;
}

/** Puts removed copies back, except where a newer one is there by now. */
export function restoreCopies(removed: Variables): void {
	for (const [name, value] of Object.entries(removed)) {
		if (process.env[name] !== undefined) continue;
		process.env[name] = value;
		copies.set(name, value);
	}
}

/** Call it before Start and Nitro copy the files, and what it returns afterwards. */
export function watchCopies(mode: string, root: string): () => void {
	const shell = shellEnvironment();
	const names = [".env", ".env.local", `.env.${mode}`, `.env.${mode}.local`]
		.map((name) => join(root, name))
		.filter((path) => existsSync(path))
		.flatMap((path) => Object.keys(parseEnv(readFileSync(path, "utf8"))))
		.filter((name) => shell[name] === undefined);
	return () => {
		for (const name of names) {
			const value = process.env[name];
			if (value !== undefined) copies.set(name, value);
		}
	};
}

/** `.env` and `.env.local` as `loadEnv` reads them, with every `$NAME` replaced. */
export function expandDotenv(dir: string): Variables {
	const removed = removeCopies();
	try {
		// No file belongs to this mode.
		return loadEnv("neon-no-mode", dir, "");
	} finally {
		restoreCopies(removed);
	}
}
