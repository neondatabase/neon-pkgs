import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * The env var that carries the gateway token to Claude Code. It is the only place the token
 * goes: never argv, never the settings file. `apiKeyHelper` reads it back, and hooks that call
 * the gateway themselves read it too.
 */
export const GATEWAY_TOKEN_ENV = "NEON_CLAUDE_GATEWAY_TOKEN";

export const DEFAULT_MODEL = "claude-sonnet-5-5";

/** What Claude Code's `/model` aliases map to on the gateway. */
export const PINNED_MODELS = {
	opus: "claude-opus-5-5",
	sonnet: "claude-sonnet-5-5",
	haiku: "claude-haiku-5-5",
} as const;

/**
 * Blanked in the launch settings, so the user's environment can't pick another backend or add
 * a credential: the keys Claude Code would send, and every provider switch it honours (as of
 * 2.1.325; `CLAUDE_CODE_USE_GATEWAY` is the host-managed gateway).
 */
const BLANKED_ENV = [
	"ANTHROPIC_API_KEY",
	"ANTHROPIC_AUTH_TOKEN",
	"ANTHROPIC_CUSTOM_HEADERS",
	"CLAUDE_CODE_USE_BEDROCK",
	"CLAUDE_CODE_USE_VERTEX",
	"CLAUDE_CODE_USE_FOUNDRY",
	"CLAUDE_CODE_USE_ANTHROPIC_AWS",
	"CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
	"CLAUDE_CODE_USE_MANTLE",
	"CLAUDE_CODE_USE_GATEWAY",
] as const;

export type ClaudeSettings = Record<string, unknown>;

/**
 * Launch-scoped Claude Code settings that send every model request to the gateway's
 * Anthropic dialect.
 *
 * The model ids are Neon's bare ids. The gateway matches them exactly, so Claude Code's own
 * default ids and `[1m]` suffixes would get a 400. The empty values switch off any provider,
 * key or header the user's environment selects, so the request cannot leave for another
 * backend. Managed settings outrank these; `managed.ts` checks them before the launch.
 */
export const buildGatewaySettings = ({
	baseUrl,
	model,
}: {
	baseUrl: string;
	model: string;
}): ClaudeSettings => ({
	apiKeyHelper: `printenv ${GATEWAY_TOKEN_ENV}`,
	env: {
		ANTHROPIC_BASE_URL: `${baseUrl}/anthropic`,
		...Object.fromEntries(BLANKED_ENV.map((name) => [name, ""])),
		ANTHROPIC_MODEL: model,
		ANTHROPIC_DEFAULT_OPUS_MODEL: PINNED_MODELS.opus,
		ANTHROPIC_DEFAULT_SONNET_MODEL: PINNED_MODELS.sonnet,
		ANTHROPIC_DEFAULT_HAIKU_MODEL: PINNED_MODELS.haiku,
		CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: "1",
	},
});

const SETTINGS_FLAG = "--settings";

/**
 * Claude Code honours only one `--settings`, so a user's own is taken out of the passthrough
 * args and merged into ours. With several, the last one wins.
 */
export const splitSettingsArg = (
	args: readonly string[],
): { settings?: string; rest: string[] } => {
	const rest: string[] = [];
	let settings: string | undefined;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === SETTINGS_FLAG) {
			if (i + 1 >= args.length) {
				throw new Error(
					"--settings needs a value: a settings file path or a JSON object",
				);
			}
			settings = args[++i];
		} else if (arg.startsWith(`${SETTINGS_FLAG}=`)) {
			settings = arg.slice(SETTINGS_FLAG.length + 1);
		} else {
			rest.push(arg);
		}
	}
	return settings === undefined ? { rest } : { settings, rest };
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** Like Claude Code's `--settings`: a JSON object inline, or else a path to a JSON file. */
export const readUserSettings = async (
	value: string,
): Promise<ClaudeSettings> => {
	try {
		const text = value.trimStart().startsWith("{")
			? value
			: await readFile(value, "utf8");
		const parsed: unknown = JSON.parse(text);
		if (!isPlainObject(parsed)) {
			throw new Error("not a JSON object");
		}
		return parsed;
	} catch (err) {
		const reason =
			err instanceof Error &&
			"code" in err &&
			typeof err.code === "string"
				? err.code
				: err instanceof Error
					? err.message
					: String(err);
		throw new Error(`Could not read --settings ${value}: ${reason}`);
	}
};

/**
 * The launch model: `--model`, else the passthrough `--settings` `model`, else the default.
 * Claude Code itself ignores the settings `model` once `ANTHROPIC_MODEL` is set, so it is read
 * here.
 */
export const resolveLaunchModel = (
	flag: string | undefined,
	userSettings: ClaudeSettings,
): string => {
	if (flag) return flag;
	const { model } = userSettings;
	return typeof model === "string" && model.trim() ? model : DEFAULT_MODEL;
};

/** Appends a SessionStart hook group after the user's own, keeping their other hooks. */
export const addSessionStartHook = (
	settings: ClaudeSettings,
	group: Record<string, unknown>,
): ClaudeSettings => {
	const hooks = isPlainObject(settings.hooks) ? settings.hooks : {};
	const sessionStart = Array.isArray(hooks.SessionStart)
		? hooks.SessionStart
		: [];
	return {
		...settings,
		hooks: { ...hooks, SessionStart: [...sessionStart, group] },
	};
};

/** Deep-merges plain objects; for anything else, including arrays, `ours` wins outright. */
export const mergeSettings = (
	theirs: ClaudeSettings,
	ours: ClaudeSettings,
): ClaudeSettings => {
	const merged: ClaudeSettings = { ...theirs };
	for (const [key, value] of Object.entries(ours)) {
		const existing = merged[key];
		merged[key] =
			isPlainObject(existing) && isPlainObject(value)
				? mergeSettings(existing, value)
				: value;
	}
	return merged;
};

/**
 * Whether the user has their own `statusLine`: in the passthrough `--settings`, or in the
 * Claude Code user, project or local settings, which our `--settings` would override.
 * Unreadable files count as having none.
 */
export const hasCustomStatusLine = async (
	userSettings: ClaudeSettings,
	{
		env = process.env,
		cwd = process.cwd(),
	}: { env?: NodeJS.ProcessEnv; cwd?: string } = {},
): Promise<boolean> => {
	if (userSettings.statusLine !== undefined) return true;
	const files = [
		join(
			env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"),
			"settings.json",
		),
		join(cwd, ".claude", "settings.json"),
		join(cwd, ".claude", "settings.local.json"),
	];
	for (const file of files) {
		try {
			const parsed: unknown = JSON.parse(await readFile(file, "utf8"));
			if (isPlainObject(parsed) && parsed.statusLine !== undefined)
				return true;
		} catch {
			// Missing or not JSON: no status line from this file.
		}
	}
	return false;
};
