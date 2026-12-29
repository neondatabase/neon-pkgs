import { readFileSync } from "node:fs";
import { join } from "node:path";
import { defaultDir, ensureConfigDir } from "../config.js";
import { getCliName } from "../utils/cli_name.js";
import { helpWidth } from "../utils/help_text.js";
import { writeJsonFile } from "../utils/json_file.js";
import {
	GITHUB_RAW_ENV,
	openRegistry,
	REGISTRY_DIR_ENV,
	REGISTRY_URL_ENV,
} from "./source.js";

const CACHE_FILE = "function-templates.json";
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const LIMIT_MS = 2000;

type Cache = { source: string; fetchedAt: number; ids: string[] };

export const isHelpRequested = (): boolean =>
	process.argv.some((arg) => arg === "--help" || arg === "-h");

/**
 * The templates for `functions add --help`. The registry changes without a CLI release, so they
 * come from there once a day, and help never waits longer than {@link LIMIT_MS} for it.
 */
export const templatesHelp = async (): Promise<string> => {
	const path = join(defaultDir, CACHE_FILE);
	const source = [REGISTRY_DIR_ENV, REGISTRY_URL_ENV, GITHUB_RAW_ENV]
		.map((name) => process.env[name] ?? "")
		.join(" ");
	const cached = readCache(path);
	let ids = cached?.source === source ? cached.ids : undefined;
	if (
		ids === undefined ||
		Date.now() - (cached?.fetchedAt ?? 0) > CACHE_TTL_MS
	) {
		const registry = await Promise.race([
			openRegistry().catch(() => undefined),
			new Promise<undefined>((resolve) =>
				setTimeout(resolve, LIMIT_MS, undefined),
			),
		]);
		if (registry) {
			ids = registry.entries.map(({ id }) => id).sort();
			// The default is two registries. A list with only one of them would last a day.
			if (registry.sources.length > 1 || source.trim() !== "") {
				const cache: Cache = { source, fetchedAt: Date.now(), ids };
				ensureConfigDir({ _: [], $0: "", "config-dir": defaultDir });
				writeJsonFile(path, cache, "template list");
			}
		}
	}
	const more = `\`${getCliName()} functions templates list\` describes them, as does https://neon.com/functions/templates`;
	return ids
		? `Templates for --template:\n${inColumns(ids, helpWidth())}\n${more}`
		: `Templates for --template: ${more}`;
};

const readCache = (path: string): Cache | undefined => {
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return undefined;
	}
};

/** Down each column, then across. */
export const inColumns = (names: readonly string[], width: number): string => {
	const cell = Math.max(...names.map((name) => name.length)) + 2;
	const columns = Math.max(1, Math.floor((width - 2) / cell));
	const rows = Math.ceil(names.length / columns);
	return Array.from({ length: rows }, (_, row) =>
		`  ${names
			.filter((_, index) => index % rows === row)
			.map((name) => name.padEnd(cell))
			.join("")}`.trimEnd(),
	).join("\n");
};
