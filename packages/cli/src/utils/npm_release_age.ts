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

const configValue = (output: string, key: string): string | undefined =>
	new RegExp(`^${key}=(.*?)\\r?$`, "m").exec(output)?.[1];

/**
 * The newest publish time a release may have: 7 days ago, or npm's own `before` /
 * `min-release-age` when stricter. `npmConfig` is the output of
 * `npm config get npm-version offline before min-release-age`.
 */
export const releaseCutoff = (now: number, npmConfig: string): number => {
	const limits = [now - RELEASE_AGE_DAYS * DAY_MS];
	const before = configValue(npmConfig, "before");
	if (before !== undefined) {
		limits.push(Date.parse(before));
	}
	const age = configValue(npmConfig, "min-release-age");
	if (age !== undefined && age.trim() !== "") {
		limits.push(now - Number(age) * DAY_MS);
	}
	return Math.min(...limits.filter((limit) => !Number.isNaN(limit)));
};

const npmMajorMinor = (npmConfig: string): [number, number] => {
	const version = configValue(npmConfig, "npm-version");
	const match = /^(\d+)\.(\d+)\./.exec(version ?? "");
	if (!match) {
		throw new Error(
			`Could not read npm's release settings: \`npm ${NPM_CONFIG_ARGS.join(" ")}\` printed no npm-version:\n${npmConfig}`,
		);
	}
	return [Number(match[1]), Number(match[2])];
};

const isSet = (value: string | undefined): boolean =>
	value !== undefined && !["", "null", "undefined"].includes(value);

/**
 * The npx flag that holds a package and every dependency npm installs for it to releases at
 * least 7 days old, or `undefined` when npx needs none:
 *
 * - npm offline: npm fetches nothing, so no registry cooldown applies, and the cache may hold
 *   only the newest tarballs.
 * - npm before 11.10, which has no `min-release-age`: `--before=<releaseCutoff>`. The flag
 *   overrides npm's own `before`, so the date includes it.
 * - npm 11.10 through 11.14: `--min-release-age=7` when npm sets neither `before` nor
 *   `min-release-age`, else nothing. These releases refuse `--before` while an `.npmrc` sets
 *   `min-release-age` and `--min-release-age` while an `.npmrc` sets `before`, and through
 *   11.13 they report an `.npmrc` `min-release-age` as `before`, so no flag can be added to a
 *   user's setting.
 * - npm 11.15 or newer: `--min-release-age=7`, or nothing when npm's own setting is already at
 *   least that strict.
 */
export const releaseAgeFlag = (
	now: number,
	npmConfig: string,
): string | undefined => {
	// npm prints `offline` as given and runs cache-only for any value but these.
	const offline = configValue(npmConfig, "offline");
	if (offline !== undefined && !["", "false", "null"].includes(offline)) {
		return undefined;
	}
	const cutoff = releaseCutoff(now, npmConfig);
	const [major, minor] = npmMajorMinor(npmConfig);
	if (major < 11 || (major === 11 && minor < 10)) {
		return `--before=${new Date(cutoff).toISOString()}`;
	}
	const userSet =
		isSet(configValue(npmConfig, "before")) ||
		isSet(configValue(npmConfig, "min-release-age"));
	if (major === 11 && minor <= 14 && userSet) {
		return undefined;
	}
	return cutoff < now - RELEASE_AGE_DAYS * DAY_MS
		? undefined
		: `--min-release-age=${RELEASE_AGE_DAYS}`;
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
	let config: string;
	try {
		const result = await execa("npm", NPM_CONFIG_ARGS, {
			cwd: options.cwd,
			env: options.env,
			extendEnv: false,
			stdio: "pipe",
			timeout: NPM_TIMEOUT_MS,
		});
		config = result.stdout;
	} catch (error) {
		if (isExecaFailure(error) && error.code !== "ENOENT") {
			const detail =
				typeof error.stderr === "string" && error.stderr.trim() !== ""
					? error.stderr.trim()
					: error.shortMessage;
			throw new Error(
				`Could not read npm's release settings with \`npm ${NPM_CONFIG_ARGS.join(" ")}\`:\n${detail}`,
			);
		}
		throw error;
	}
	return releaseAgeFlag(Date.now(), config);
};

const isExecaFailure = (
	error: unknown,
): error is { code?: unknown; stderr?: unknown; shortMessage: string } =>
	typeof error === "object" &&
	error !== null &&
	"shortMessage" in error &&
	typeof error.shortMessage === "string";
