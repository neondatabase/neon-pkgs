import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import { log } from "../log.js";

/**
 * Claude Code's managed settings outrank every other settings source, the launch's `--settings`
 * included. A managed `apiKeyHelper` or `ANTHROPIC_BASE_URL` would send this launch's requests,
 * or its gateway token, somewhere else. So `neon claude` reads them before it mints anything.
 *
 * What it can't read: macOS MDM profiles (plist) and server-managed settings. The SessionStart
 * guard (`guard_hook.ts`) covers the base URL at run time whichever source set it.
 */

/** For tests only: the dir that holds `managed-settings.json` and `managed-settings.d`. */
export const MANAGED_SETTINGS_DIR_ENV = "NEON_CLAUDE_MANAGED_SETTINGS_DIR";

const MANAGED_FILE = "managed-settings.json";
const DROP_IN_DIR = "managed-settings.d";

/** Where Claude Code reads its managed settings file and drop-ins. Windows is unsupported. */
export const managedSettingsDir = (
	platform: NodeJS.Platform = process.platform,
	env: NodeJS.ProcessEnv = process.env,
): string =>
	env[MANAGED_SETTINGS_DIR_ENV] ||
	(platform === "darwin"
		? "/Library/Application Support/ClaudeCode"
		: "/etc/claude-code");

/** The env keys that pick the backend, the credential, or the model. */
const CREDENTIAL_ENV_KEYS = new Set([
	"ANTHROPIC_BASE_URL",
	"ANTHROPIC_API_KEY",
	"ANTHROPIC_AUTH_TOKEN",
	"ANTHROPIC_CUSTOM_HEADERS",
]);
const isOverridingEnvKey = (key: string) =>
	CREDENTIAL_ENV_KEYS.has(key) ||
	/^ANTHROPIC_.*MODEL$/.test(key) ||
	key.startsWith("CLAUDE_CODE_USE_");

const isSet = (value: unknown) =>
	value !== undefined && value !== null && value !== "";

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** The overriding keys a managed settings object sets, as `apiKeyHelper` or `env.<NAME>`. */
export const overridingKeys = (settings: unknown): string[] => {
	if (!isPlainObject(settings)) return [];
	const keys: string[] = [];
	if (isSet(settings.apiKeyHelper)) keys.push("apiKeyHelper");
	if (isPlainObject(settings.env)) {
		for (const [key, value] of Object.entries(settings.env)) {
			if (isOverridingEnvKey(key) && isSet(value))
				keys.push(`env.${key}`);
		}
	}
	return keys;
};

export type ManagedFindings = {
	/** Files that set overriding keys: the file and the key names, never the values. */
	overrides: { file: string; keys: string[] }[];
	/** Files that exist but could not be read or parsed. */
	unreadable: { file: string; reason: string }[];
};

const errorCode = (err: unknown): string =>
	err instanceof Error && "code" in err && typeof err.code === "string"
		? err.code
		: err instanceof Error
			? err.message
			: String(err);

/** The managed file, then its drop-ins in name order: `*.json`, not starting with a dot. */
const managedFiles = async (dir: string): Promise<string[]> => {
	const files = [join(dir, MANAGED_FILE)];
	try {
		const entries = await readdir(join(dir, DROP_IN_DIR), {
			withFileTypes: true,
		});
		files.push(
			...entries
				.filter(
					(entry) =>
						(entry.isFile() || entry.isSymbolicLink()) &&
						entry.name.endsWith(".json") &&
						!entry.name.startsWith("."),
				)
				.map((entry) => entry.name)
				.sort()
				.map((name) => join(dir, DROP_IN_DIR, name)),
		);
	} catch {
		// No drop-in dir.
	}
	return files;
};

export const findManagedOverrides = async (
	dir: string,
): Promise<ManagedFindings> => {
	const findings: ManagedFindings = { overrides: [], unreadable: [] };
	for (const file of await managedFiles(dir)) {
		let text: string;
		try {
			text = await readFile(file, "utf8");
		} catch (err) {
			const code = errorCode(err);
			if (code !== "ENOENT")
				findings.unreadable.push({ file, reason: code });
			continue;
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(text);
		} catch {
			findings.unreadable.push({ file, reason: "not valid JSON" });
			continue;
		}
		const keys = overridingKeys(parsed);
		if (keys.length > 0) findings.overrides.push({ file, keys });
	}
	return findings;
};

const describeOverrides = (overrides: ManagedFindings["overrides"]) =>
	overrides
		.map(({ file, keys }) => `${file} sets ${keys.join(", ")}`)
		.join("; ");

/**
 * Refuses to launch when Claude Code's managed settings set a credential, base URL, model, or
 * provider key, since they would win over the launch's own. `allow` turns that into a warning.
 */
export const checkManagedSettings = async ({
	allow,
	dir = managedSettingsDir(),
}: {
	allow: boolean;
	dir?: string;
}): Promise<void> => {
	const { overrides, unreadable } = await findManagedOverrides(dir);
	for (const { file, reason } of unreadable) {
		log.warning(
			`Could not read Claude Code's managed settings ${file} (${reason}); if Claude Code can, its keys outrank neon claude's settings.`,
		);
	}
	if (overrides.length === 0) return;
	const found = describeOverrides(overrides);
	if (allow) {
		log.warning(
			`--allow-managed-settings: Claude Code's managed settings outrank neon claude's, so requests and the gateway credential may not go to the Neon AI Gateway: ${found}.`,
		);
		return;
	}
	throw new Error(
		`Claude Code's managed settings on this machine outrank neon claude's launch settings, so requests or the gateway credential could go to another backend: ${found}. ` +
			"Ask the machine's administrator to remove those keys, or pass --allow-managed-settings to launch anyway.",
	);
};
