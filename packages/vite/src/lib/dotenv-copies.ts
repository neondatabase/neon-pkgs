import { loadEnv } from "vite";

type Variables = Record<string, string>;

/**
 * TanStack Start and Nitro copy every dotenv file into `process.env`, where a copy looks like a
 * variable of the shell: it would win over a file that changed since, and hide that the shell
 * lacks it. These are the copies that are there now. All plugins share them, because Vite makes
 * a new one when it restarts.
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

/** What the dotenv files set and `shell` does not, read as Start and Nitro do. */
export function readCopies(
	mode: string,
	root: string,
	shell: NodeJS.ProcessEnv,
): Variables {
	removeCopies();
	return Object.fromEntries(
		Object.entries(loadEnv(mode, root, "")).filter(
			([name]) => shell[name] === undefined,
		),
	);
}

/** Remembers which of `variables` were copied. */
export function noteCopies(variables: Variables): void {
	for (const [name, value] of Object.entries(variables)) {
		if (process.env[name] === value) copies.set(name, value);
	}
}
