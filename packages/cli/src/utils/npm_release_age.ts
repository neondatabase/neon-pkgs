import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { execa } from "execa";

/** The minimum age of every release npx installs. npm's `min-release-age` or `before` can raise it. */
const RELEASE_AGE_DAYS = 7;

const DAY_MS = 24 * 60 * 60 * 1000;
const NPM_TIMEOUT_MS = 60_000;
const NPM_CONFIG_ARGS = [
	"config",
	"get",
	"npm-version",
	"offline",
	"before",
	"min-release-age",
];
const WORKSPACE_ENV_KEYS = new Set([
	"NPM_CONFIG_WORKSPACE",
	"NPM_CONFIG_WORKSPACES",
]);
const RELATIVE_CONFIG_PATH_ENV_KEYS = new Set([
	"NPM_CONFIG_USERCONFIG",
	"NPM_CONFIG_GLOBALCONFIG",
	"NPM_CONFIG_PREFIX",
]);
const CONFIG_SOURCE_RANK: Record<string, number> = {
	builtin: 0,
	global: 1,
	user: 2,
	project: 3,
	env: 4,
	cli: 5,
};

export type ReleaseSetting = "before" | "min-release-age";

/**
 * Thrown when npm's release settings could not be read. `message` is a fixed string safe for
 * error telemetry; `diagnostic` holds the raw npm output for local terminal display only.
 */
export class NpmReleaseAgeError extends Error {
	readonly diagnostic: string | undefined;

	constructor(message: string, diagnostic?: string) {
		super(message);
		this.name = "NpmReleaseAgeError";
		this.diagnostic = diagnostic;
	}
}

const configValue = (output: string, key: string): string | undefined =>
	new RegExp(`^${key}=(.*?)\\r?$`, "m").exec(output)?.[1];

const parseBeforeCutoff = (npmConfig: string): number | undefined => {
	const before = configValue(npmConfig, "before");
	if (before === undefined) {
		return undefined;
	}
	const parsed = Date.parse(before);
	return Number.isNaN(parsed) ? undefined : parsed;
};

const parseMinAgeCutoff = (
	now: number,
	npmConfig: string,
): number | undefined => {
	const age = configValue(npmConfig, "min-release-age");
	if (age === undefined || age.trim() === "") {
		return undefined;
	}
	const days = Number(age);
	return Number.isNaN(days) ? undefined : now - days * DAY_MS;
};

/**
 * Determines which of `before` or `min-release-age` wins from `npm config list` output.
 * Across sources, npm applies `cli > env > project > user > global > builtin`; within the
 * same source, `before` wins over `min-release-age`.
 */
export const activeReleaseSetting = (
	configList: string,
): ReleaseSetting | undefined => {
	let currentRank: number | undefined;
	let beforeRank = -1;
	let minAgeRank = -1;
	for (const line of configList.split(/\r?\n/)) {
		const header = /^;\s*"([^"]+)"\s+config from\b/.exec(line);
		if (header) {
			currentRank = CONFIG_SOURCE_RANK[header[1]];
			continue;
		}
		if (line.startsWith(";")) {
			if (
				/^;\s*"publishConfig"\s+from\b|^;\s*node bin location\s*=|^;\s*environment-related config\b/.test(
					line,
				)
			) {
				currentRank = undefined;
			}
			continue;
		}
		if (currentRank === undefined) {
			continue;
		}
		if (/^before\s*=/.test(line)) {
			beforeRank = Math.max(beforeRank, currentRank);
		} else if (/^min-release-age\s*=/.test(line)) {
			minAgeRank = Math.max(minAgeRank, currentRank);
		}
	}
	if (beforeRank === -1 && minAgeRank === -1) {
		return undefined;
	}
	return beforeRank >= minAgeRank ? "before" : "min-release-age";
};

/**
 * npm's effective release cutoff when the user configured `before` or `min-release-age`,
 * or `undefined` when neither is set. When both are set, `activeSetting` selects the
 * higher-priority npm config source (`before` wins within the same source).
 */
const userCutoff = (
	now: number,
	npmConfig: string,
	activeSetting?: ReleaseSetting,
): number | undefined => {
	const before = parseBeforeCutoff(npmConfig);
	const minAge = parseMinAgeCutoff(now, npmConfig);
	if (before !== undefined && minAge !== undefined) {
		return activeSetting === "min-release-age" ? minAge : before;
	}
	return before ?? minAge;
};

/**
 * The newest publish time a release may have: 7 days ago, or npm's own `before` /
 * `min-release-age` when stricter. `npmConfig` is the output of
 * `npm config get npm-version offline before min-release-age`.
 */
export const releaseCutoff = (
	now: number,
	npmConfig: string,
	options?: { activeSetting?: ReleaseSetting },
): number => {
	const floor = now - RELEASE_AGE_DAYS * DAY_MS;
	const configured = userCutoff(now, npmConfig, options?.activeSetting);
	return configured === undefined ? floor : Math.min(floor, configured);
};

const npmMajorMinor = (npmConfig: string): [number, number] => {
	const version = configValue(npmConfig, "npm-version");
	const match = /^(\d+)\.(\d+)\./.exec(version ?? "");
	if (!match) {
		throw new NpmReleaseAgeError(
			`Could not read npm's release settings: \`npm ${NPM_CONFIG_ARGS.join(" ")}\` printed no npm-version.`,
			npmConfig.trim() || undefined,
		);
	}
	return [Number(match[1]), Number(match[2])];
};

const isSet = (value: string | undefined): boolean =>
	value !== undefined && !["", "null", "undefined"].includes(value);

/**
 * Pure decision for `releaseAgeFlag`:
 * - `"flag"`: pass `flag` to `npx` (or no flag when `flag` is `undefined`).
 * - `"resolve-precedence"`: both `before` and `min-release-age` are set and disagree on
 *   whether npm's policy is stricter than 7 days; inspect `npm config list` to find which
 *   config source wins.
 * - `"probe-min-release-age"`: npm 11.10–11.14 has a looser configured cutoff whose origin
 *   (`before` vs `min-release-age`) cannot be distinguished from `npm config get` alone; pass
 *   `--min-release-age=7` if npm accepts it, otherwise `fallback` (`--before=<cutoff>`).
 */
export type ReleaseAgeDecision =
	| { kind: "flag"; flag: string | undefined }
	| { kind: "resolve-precedence" }
	| { kind: "probe-min-release-age"; candidate: string; fallback: string };

export const decideReleaseAge = (
	now: number,
	npmConfig: string,
	options?: { activeSetting?: ReleaseSetting },
): ReleaseAgeDecision => {
	// npm prints `offline` as given and runs cache-only for any value but these.
	const offline = configValue(npmConfig, "offline");
	if (
		offline !== undefined &&
		!["", "false", "null", "undefined"].includes(offline)
	) {
		return { kind: "flag", flag: undefined };
	}
	const floor = now - RELEASE_AGE_DAYS * DAY_MS;
	const [major, minor] = npmMajorMinor(npmConfig);
	const before = parseBeforeCutoff(npmConfig);
	const minAge = parseMinAgeCutoff(now, npmConfig);
	if (major < 11 || (major === 11 && minor < 10)) {
		// npm before 11.10 ignores `min-release-age`, so it can never relax `before`.
		// Still honor a stricter `min-release-age` when set alongside or without `before`.
		const cutoff = Math.min(
			floor,
			before ?? Number.POSITIVE_INFINITY,
			minAge ?? Number.POSITIVE_INFINITY,
		);
		return {
			kind: "flag",
			flag: `--before=${new Date(cutoff).toISOString()}`,
		};
	}
	if (
		options?.activeSetting === undefined &&
		before !== undefined &&
		minAge !== undefined &&
		before <= floor !== minAge <= floor
	) {
		return { kind: "resolve-precedence" };
	}
	const configured = userCutoff(now, npmConfig, options?.activeSetting);
	if (configured !== undefined && configured <= floor) {
		return { kind: "flag", flag: undefined };
	}
	const minAgeFlag = `--min-release-age=${RELEASE_AGE_DAYS}`;
	if (major === 11 && minor <= 14) {
		const hasBefore = isSet(configValue(npmConfig, "before"));
		const hasMinAge = isSet(configValue(npmConfig, "min-release-age"));
		if (hasBefore) {
			return {
				kind: "probe-min-release-age",
				candidate: minAgeFlag,
				fallback: `--before=${new Date(floor).toISOString()}`,
			};
		}
		if (hasMinAge) {
			return { kind: "flag", flag: minAgeFlag };
		}
	}
	return { kind: "flag", flag: minAgeFlag };
};

/**
 * The npx flag that holds a package and every dependency npm installs for it to releases at
 * least 7 days old, or `undefined` when npx needs none.
 */
export const releaseAgeFlag = (
	now: number,
	npmConfig: string,
	options?: {
		activeSetting?: ReleaseSetting;
		minReleaseAgeAllowed?: boolean;
	},
): string | undefined => {
	let decision = decideReleaseAge(now, npmConfig, options);
	if (decision.kind === "resolve-precedence") {
		decision = decideReleaseAge(now, npmConfig, {
			activeSetting: options?.activeSetting ?? "before",
		});
	}
	if (decision.kind === "flag") {
		return decision.flag;
	}
	if (decision.kind === "probe-min-release-age") {
		return options?.minReleaseAgeAllowed === true
			? decision.candidate
			: decision.fallback;
	}
	return undefined;
};

const envWithoutWorkspaceKeys = (
	base: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv => {
	const env: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(base)) {
		if (!WORKSPACE_ENV_KEYS.has(key.toUpperCase())) {
			env[key] = value;
		}
	}
	return env;
};

const errorDetail = (error: {
	stderr?: unknown;
	shortMessage: string;
}): string =>
	typeof error.stderr === "string" && error.stderr.trim() !== ""
		? error.stderr.trim()
		: error.shortMessage;

const isNoWorkspacesError = (detail: string): boolean =>
	detail.includes("ENOWORKSPACES") ||
	detail.includes("This command does not support workspaces");

const isWorkspaceFlagConflict = (detail: string): boolean =>
	/Can\s*not use --no-workspaces and --workspace at the same time/i.test(
		detail,
	);

const resolveNpmPath = (value: string, cwd: string, home: string): string => {
	const unquoted = value.replace(/^(['"])(.*)\1$/, "$2");
	if (unquoted === "" || unquoted.includes("${")) {
		return unquoted;
	}
	if (unquoted.startsWith("~/")) {
		return join(home, unquoted.slice(2));
	}
	return resolve(cwd, unquoted);
};

const resolveEnvConfigPaths = (
	env: NodeJS.ProcessEnv,
	cwd: string,
	home: string,
): NodeJS.ProcessEnv => {
	const resolved: NodeJS.ProcessEnv = { ...env };
	for (const [key, value] of Object.entries(env)) {
		if (
			RELATIVE_CONFIG_PATH_ENV_KEYS.has(key.toUpperCase()) &&
			value !== undefined &&
			value !== ""
		) {
			resolved[key] = resolveNpmPath(value, cwd, home);
		}
	}
	return resolved;
};

const keepReleaseSettings = (
	npmrc: string,
	options?: { includeGlobalPaths?: boolean; cwd?: string; home?: string },
): string => {
	const pattern = options?.includeGlobalPaths
		? /^\s*(?:offline(?:\s*(?:[=#;].*)?)?$|before\s*=|min-release-age\s*=|prefix\s*=|globalconfig\s*=)/i
		: /^\s*(?:offline(?:\s*(?:[=#;].*)?)?$|before\s*=|min-release-age\s*=)/i;
	const lines: string[] = [];
	for (const line of npmrc.split(/\r?\n/)) {
		if (!pattern.test(line)) {
			continue;
		}
		if (
			options?.includeGlobalPaths &&
			options.cwd !== undefined &&
			options.home !== undefined
		) {
			const pathLine = /^\s*(prefix|globalconfig)\s*=\s*(.+?)\s*$/i.exec(
				line,
			);
			if (pathLine) {
				const resolved = resolveNpmPath(
					pathLine[2],
					options.cwd,
					options.home,
				);
				lines.push(`${pathLine[1]}=${resolved}`);
				continue;
			}
		}
		lines.push(line);
	}
	return lines.join("\n");
};

const envValue = (env: NodeJS.ProcessEnv, name: string): string | undefined => {
	const target = name.toUpperCase();
	for (const [key, value] of Object.entries(env)) {
		if (
			key.toUpperCase() === target &&
			value !== undefined &&
			value !== ""
		) {
			return value;
		}
	}
	return undefined;
};

const writeSanitizedNpmrc = (
	srcPath: string | undefined,
	destPath: string,
	options?: { includeGlobalPaths?: boolean; cwd?: string; home?: string },
): string => {
	let content = "";
	if (srcPath !== undefined) {
		try {
			content = keepReleaseSettings(
				readFileSync(srcPath, "utf8"),
				options,
			);
		} catch {
			// Missing or unreadable npmrc leaves an empty sanitized copy.
		}
	}
	writeFileSync(destPath, content, { mode: 0o600 });
	return content;
};

const configuredGlobalConfigPath = (
	userNpmrc: string,
	cwd: string,
	home: string,
): string | undefined => {
	let value: string | undefined;
	for (const line of userNpmrc.split(/\r?\n/)) {
		const match = /^\s*globalconfig\s*=\s*(.+?)\s*$/i.exec(line);
		if (match) {
			value = match[1];
		}
	}
	if (value === undefined || value === "") {
		return undefined;
	}
	return resolveNpmPath(value, cwd, home);
};

/**
 * Walks up from `cwd` to find the npm workspace root (an ancestor `package.json` declaring
 * `workspaces`), falling back to the nearest `package.json` directory or `cwd`.
 */
const findWorkspaceRoot = (cwd: string): string => {
	let dir = resolve(cwd);
	let nearestPkg: string | undefined;
	while (true) {
		const pkgPath = join(dir, "package.json");
		if (existsSync(pkgPath)) {
			nearestPkg ??= dir;
			try {
				const pkg: unknown = JSON.parse(readFileSync(pkgPath, "utf8"));
				if (
					typeof pkg === "object" &&
					pkg !== null &&
					"workspaces" in pkg &&
					pkg.workspaces !== undefined
				) {
					return dir;
				}
			} catch {
				// Ignore unreadable or malformed package.json while walking up.
			}
		}
		const parent = dirname(dir);
		if (parent === dir) {
			return nearestPkg ?? resolve(cwd);
		}
		dir = parent;
	}
};

const runNpmConfig = async (
	args: readonly string[],
	options: { cwd: string; env: NodeJS.ProcessEnv },
): Promise<string> => {
	const env = envWithoutWorkspaceKeys(options.env);
	const execOpts = {
		cwd: options.cwd,
		env,
		extendEnv: false,
		stdio: "pipe" as const,
		timeout: NPM_TIMEOUT_MS,
	};
	try {
		return (await execa("npm", args, execOpts)).stdout;
	} catch (error) {
		if (!isExecaFailure(error) || error.code === "ENOENT") {
			throw error;
		}
		const detail = errorDetail(error);
		if (!isNoWorkspacesError(detail)) {
			throw error;
		}
		// `npm config get` rejects workspaces (`ENOWORKSPACES`), including inside a workspace
		// member directory or when `.npmrc` sets `workspaces=true` / `workspace=...`.
		// Copy only release-age, offline, and global-path settings (omitting workspace
		// selectors and any credentials, with relative paths resolved against `options.cwd`)
		// into a private temporary directory so npm evaluates global, user, project, and env
		// precedence identically to `npx`.
		const prefix = findWorkspaceRoot(options.cwd);
		const home =
			envValue(env, "HOME") ?? envValue(env, "USERPROFILE") ?? homedir();
		const retryExecOpts = {
			...execOpts,
			env: resolveEnvConfigPaths(env, options.cwd, home),
		};
		const tempPrefix = mkdtempSync(join(tmpdir(), "neon-npm-prefix-"));
		try {
			writeFileSync(join(tempPrefix, "package.json"), "{}\n", {
				mode: 0o600,
			});
			writeSanitizedNpmrc(
				join(prefix, ".npmrc"),
				join(tempPrefix, ".npmrc"),
			);
			const userConfigSrc =
				envValue(retryExecOpts.env, "NPM_CONFIG_USERCONFIG") ??
				join(home, ".npmrc");
			const tempUserConfig = join(tempPrefix, "user.npmrc");
			const sanitizedUserConfig = writeSanitizedNpmrc(
				userConfigSrc,
				tempUserConfig,
				{ includeGlobalPaths: true, cwd: options.cwd, home },
			);
			try {
				return (
					await execa(
						"npm",
						[
							...args,
							"--userconfig",
							tempUserConfig,
							"--workspaces=false",
						],
						{ ...retryExecOpts, cwd: tempPrefix },
					)
				).stdout;
			} catch (globalConflict) {
				if (
					!isExecaFailure(globalConflict) ||
					!isWorkspaceFlagConflict(errorDetail(globalConflict))
				) {
					throw globalConflict;
				}
				const tempGlobalConfig = join(tempPrefix, "global.npmrc");
				let resolvedGlobalConfig =
					envValue(retryExecOpts.env, "NPM_CONFIG_GLOBALCONFIG") ??
					configuredGlobalConfigPath(
						sanitizedUserConfig,
						options.cwd,
						home,
					);
				if (resolvedGlobalConfig === undefined) {
					writeFileSync(tempGlobalConfig, "", { mode: 0o600 });
					const { stdout: globalPrefix } = await execa(
						"npm",
						[
							"config",
							"get",
							"prefix",
							"--userconfig",
							tempUserConfig,
							"--globalconfig",
							tempGlobalConfig,
							"--workspaces=false",
						],
						{ ...retryExecOpts, cwd: tempPrefix },
					);
					const trimmedPrefix = globalPrefix.trim();
					if (trimmedPrefix !== "") {
						resolvedGlobalConfig = join(
							trimmedPrefix,
							"etc",
							"npmrc",
						);
					}
				}
				writeSanitizedNpmrc(resolvedGlobalConfig, tempGlobalConfig);
				return (
					await execa(
						"npm",
						[
							...args,
							"--userconfig",
							tempUserConfig,
							"--globalconfig",
							tempGlobalConfig,
							"--workspaces=false",
						],
						{ ...retryExecOpts, cwd: tempPrefix },
					)
				).stdout;
			}
		} finally {
			rmSync(tempPrefix, { recursive: true, force: true });
		}
	}
};

/**
 * `releaseAgeFlag` for the npm that npx runs in `cwd` with `env`, so the settings are the ones
 * the npx run reads. A missing npm rejects with execa's ENOENT error; any other npm failure
 * rejects with npm's output.
 */
export const npxReleaseAgeFlag = async (options: {
	cwd: string;
	env: NodeJS.ProcessEnv;
}): Promise<string | undefined> => {
	try {
		const config = await runNpmConfig(NPM_CONFIG_ARGS, options);
		const now = Date.now();
		let decision = decideReleaseAge(now, config);
		if (decision.kind === "resolve-precedence") {
			const configList = await runNpmConfig(
				["config", "list", "--no-json"],
				options,
			);
			decision = decideReleaseAge(now, config, {
				activeSetting: activeReleaseSetting(configList) ?? "before",
			});
		}
		if (decision.kind === "flag") {
			return decision.flag;
		}
		if (decision.kind === "probe-min-release-age") {
			try {
				await runNpmConfig(
					["config", "get", decision.candidate, "npm-version"],
					options,
				);
				return decision.candidate;
			} catch (probeError) {
				if (
					isExecaFailure(probeError) &&
					errorDetail(probeError).includes(
						"cannot be provided when using",
					)
				) {
					return decision.fallback;
				}
				throw probeError;
			}
		}
		return undefined;
	} catch (error) {
		if (isExecaFailure(error) && error.code !== "ENOENT") {
			throw new NpmReleaseAgeError(
				`Could not read npm's release settings with \`npm ${NPM_CONFIG_ARGS.join(" ")}\`.`,
				errorDetail(error),
			);
		}
		throw error;
	}
};

const isExecaFailure = (
	error: unknown,
): error is { code?: unknown; stderr?: unknown; shortMessage: string } =>
	typeof error === "object" &&
	error !== null &&
	"shortMessage" in error &&
	typeof error.shortMessage === "string";
