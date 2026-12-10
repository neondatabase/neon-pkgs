import { execa } from "execa";

/** The minimum age of every release npx installs. npm's `min-release-age` or `before` can raise it. */
const RELEASE_AGE_DAYS = 7;

const DAY_MS = 24 * 60 * 60 * 1000;
const NPM_TIMEOUT_MS = 60_000;
const NPM_CONFIG_ARGS = [
	"config",
	"get",
	"offline",
	"before",
	"min-release-age",
];

const configValue = (output: string, key: string): string | undefined =>
	new RegExp(`^${key}=(.*?)\\r?$`, "m").exec(output)?.[1];

/**
 * The newest publish time a release may have: 7 days ago, or npm's own `before` /
 * `min-release-age` when stricter. A `--before` flag overrides both settings, so the
 * cutoff passed to npx has to include them to keep a longer cooldown the user set.
 * `npmConfig` is the output of `npm config get offline before min-release-age`.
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

/**
 * The ISO date for `npx --before`, which holds a package and every dependency npm installs
 * for it to releases published by `releaseCutoff`. `undefined` when npm is offline: npm then
 * fetches nothing, so no registry cooldown applies, and the cache may hold only the newest
 * tarballs. Runs npm in `cwd` with `env`, so the settings are the ones the npx run reads. A
 * missing npm rejects with execa's ENOENT error; any other npm failure rejects with npm's
 * output.
 */
export const npxReleaseCutoff = async (options: {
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
	// npm prints `offline` as given and runs cache-only for any value but these.
	const offline = configValue(config, "offline");
	if (offline !== undefined && !["", "false", "null"].includes(offline)) {
		return undefined;
	}
	return new Date(releaseCutoff(Date.now(), config)).toISOString();
};

const isExecaFailure = (
	error: unknown,
): error is { code?: unknown; stderr?: unknown; shortMessage: string } =>
	typeof error === "object" &&
	error !== null &&
	"shortMessage" in error &&
	typeof error.shortMessage === "string";
