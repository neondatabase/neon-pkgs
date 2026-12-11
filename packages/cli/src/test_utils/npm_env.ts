import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const isNpmEnvKey = (key: string): boolean => {
	const lower = key.toLowerCase();
	return (
		lower.startsWith("npm_config_") ||
		lower === "node_auth_token" ||
		lower === "npm_token"
	);
};

const hasEnvKey = (env: Record<string, string>, target: string): boolean => {
	const lower = target.toLowerCase();
	return Object.keys(env).some((key) => key.toLowerCase() === lower);
};

/**
 * Keep registry auth and the npm tarball cache when a test replaces HOME.
 * Isolated agent detection otherwise drops ~/.npmrc (causing E401 or hangs)
 * and resets ~/.npm to an empty temp dir per test, forcing repeated cold
 * registry downloads across the suite.
 */
export const npmEnvForIsolatedHome = (): Record<string, string> => {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value === undefined || !isNpmEnvKey(key)) {
			continue;
		}
		env[key] = value;
	}
	if (!hasEnvKey(env, "npm_config_userconfig")) {
		const src = join(homedir(), ".npmrc");
		if (existsSync(src)) {
			env.npm_config_userconfig = src;
		}
	}
	if (!hasEnvKey(env, "npm_config_cache")) {
		env.npm_config_cache = join(homedir(), ".npm");
	}
	return env;
};
