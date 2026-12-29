import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { hideBin, Parser } from "yargs/helpers";
import { defaultDir } from "../config.js";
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

/**
 * The templates for `functions add --help`, or nothing when help wasn't asked for. The registry
 * changes without a CLI release, so they come from there once a day, and help never waits longer
 * than {@link LIMIT_MS} for it.
 */
export const templatesHelp = async (): Promise<string | undefined> => {
	const args = Parser(hideBin(process.argv), {
		boolean: ["help"],
		string: ["config-dir"],
		alias: { help: ["h"], "config-dir": ["configDir"] },
		configuration: { "duplicate-arguments-array": false },
	});
	if (!args.help) return undefined;
	const path = join(args["config-dir"] || defaultDir, CACHE_FILE);
	const {
		[REGISTRY_DIR_ENV]: dir,
		[REGISTRY_URL_ENV]: url,
		[GITHUB_RAW_ENV]: raw = "",
	} = process.env;
	const custom = dir ? resolve(dir) : (url ?? "");
	// A hash, because the URL of a registry can contain credentials.
	const source = createHash("sha256")
		.update(`${custom} ${raw}`)
		.digest("hex");
	const cached = readCache(path);
	let ids = cached?.source === source ? cached.ids : undefined;
	if (!ids || Date.now() - (cached?.fetchedAt ?? 0) > CACHE_TTL_MS) {
		const registry = await Promise.race([
			openRegistry().catch(() => undefined),
			new Promise<undefined>((resolve) =>
				setTimeout(resolve, LIMIT_MS, undefined),
			),
		]);
		const found = registry?.entries
			.map(({ id }) => id)
			.filter(isTemplateId)
			.sort();
		// By default there are two registries, and one of them can be unavailable.
		if (found && (custom || registry?.sources.length === 2)) {
			const cache: Cache = { source, fetchedAt: Date.now(), ids: found };
			writeJsonFile(path, cache, "template list");
			ids = found;
		}
		ids ??= found;
	}
	const more = `\`${getCliName()} functions templates list\` describes them, as does https://neon.com/functions/templates`;
	return ids
		? `Templates for --template:\n${inColumns(ids, helpWidth())}\n${more}`
		: `Templates for --template: ${more}`;
};

const isTemplateId = (id: unknown): id is string =>
	typeof id === "string" && /^[a-z0-9-]+$/.test(id);

const readCache = (path: string): Cache | undefined => {
	try {
		const { source, fetchedAt, ids } = JSON.parse(
			readFileSync(path, "utf8"),
		);
		return typeof source === "string" &&
			typeof fetchedAt === "number" &&
			Array.isArray(ids) &&
			ids.every(isTemplateId)
			? { source, fetchedAt, ids }
			: undefined;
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
