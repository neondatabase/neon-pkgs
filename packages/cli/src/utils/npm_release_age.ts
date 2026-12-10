import { execa } from "execa";
import semver from "semver";

/** The minimum release age of a pinned version. npm's `min-release-age` or `before` can raise it. */
const RELEASE_AGE_DAYS = 7;

const DAY_MS = 24 * 60 * 60 * 1000;
const NPM_TIMEOUT_MS = 60_000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const configValue = (output: string, key: string): string | undefined =>
	new RegExp(`^${key}=(.*?)\\r?$`, "m").exec(output)?.[1];

/**
 * The newest publish time a version may have: 7 days ago, or npm's own `before` /
 * `min-release-age` when stricter. npx refuses an exact version newer than those, so a
 * pin past them would break a user whose npm already enforces a longer cooldown.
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
 * The newest stable version in `npm view <name> time dist-tags versions --json` output
 * published at or before `cutoff` and no newer than `dist-tags.latest`. `undefined` when the
 * registry reports no publish times or no such version exists.
 */
export const pickAgedVersion = (
	metadata: unknown,
	cutoff: number,
): string | undefined => {
	if (!isRecord(metadata) || !isRecord(metadata.time)) {
		return undefined;
	}
	const { time } = metadata;
	const versions =
		typeof metadata.versions === "string"
			? [metadata.versions]
			: Array.isArray(metadata.versions)
				? metadata.versions
				: [];
	const distTags = metadata["dist-tags"];
	const latest =
		isRecord(distTags) && typeof distTags.latest === "string"
			? semver.valid(distTags.latest)
			: null;
	let picked: string | undefined;
	for (const version of versions) {
		if (
			typeof version !== "string" ||
			semver.valid(version) === null ||
			semver.prerelease(version) !== null ||
			(latest !== null && semver.gt(version, latest))
		) {
			continue;
		}
		const published = time[version];
		if (
			typeof published !== "string" ||
			!(Date.parse(published) <= cutoff)
		) {
			continue;
		}
		if (picked === undefined || semver.gt(version, picked)) {
			picked = version;
		}
	}
	return picked;
};

const runNpm = async (
	args: readonly string[],
	options: { cwd: string; env: NodeJS.ProcessEnv; failure: string },
): Promise<string> => {
	try {
		const result = await execa("npm", args, {
			cwd: options.cwd,
			env: options.env,
			extendEnv: false,
			stdio: "pipe",
			timeout: NPM_TIMEOUT_MS,
		});
		return result.stdout;
	} catch (error) {
		if (isExecaFailure(error) && error.code !== "ENOENT") {
			const detail =
				typeof error.stderr === "string" && error.stderr.trim() !== ""
					? error.stderr.trim()
					: error.shortMessage;
			throw new Error(`${options.failure}:\n${detail}`);
		}
		throw error;
	}
};

/**
 * `name@<version>` for the newest stable version published at least 7 days ago (see
 * `releaseCutoff`), or `name@latest` when the registry reports no publish times or every
 * release is newer. Also `name@latest` when npm is offline: npm then fetches nothing, so no
 * registry cooldown applies, and the cache may hold only the `latest` tarball. Runs npm in
 * `cwd` with `env`, so the registry, auth and proxy settings match the npx run that
 * installs the package. A missing npm rejects with execa's ENOENT error; any other npm
 * failure rejects with npm's output.
 */
export const resolveAgedPackageSpec = async (
	name: string,
	options: { cwd: string; env: NodeJS.ProcessEnv },
): Promise<string> => {
	const spec = `${name}@latest`;
	const failure = `Could not look up ${name} versions with \`npm view ${spec}\``;
	const config = await runNpm(
		["config", "get", "offline", "before", "min-release-age"],
		{
			...options,
			failure: `Could not look up ${name} versions: \`npm config get offline before min-release-age\` failed`,
		},
	);
	// npm prints `offline` as given and runs cache-only for any value but these.
	const offline = configValue(config, "offline");
	if (offline !== undefined && !["", "false", "null"].includes(offline)) {
		return spec;
	}
	const view = await runNpm(
		["view", spec, "time", "dist-tags", "versions", "--json"],
		{ ...options, failure },
	);
	// npm view prints nothing when the package has no `latest` tag.
	if (view.trim() === "") {
		return spec;
	}
	let metadata: unknown;
	try {
		metadata = JSON.parse(view);
	} catch {
		throw new Error(`${failure}: npm printed invalid JSON:\n${view}`);
	}
	const version = pickAgedVersion(
		metadata,
		releaseCutoff(Date.now(), config),
	);
	return version === undefined ? spec : `${name}@${version}`;
};

const isExecaFailure = (
	error: unknown,
): error is { code?: unknown; stderr?: unknown; shortMessage: string } =>
	typeof error === "object" &&
	error !== null &&
	"shortMessage" in error &&
	typeof error.shortMessage === "string";
