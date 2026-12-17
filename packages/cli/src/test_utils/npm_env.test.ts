import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { npmEnvForIsolatedHome } from "./npm_env.js";

const ENV_KEYS = [
	"npm_config_cache",
	"NPM_CONFIG_CACHE",
	"npm_config_userconfig",
	"NPM_CONFIG_USERCONFIG",
	"NODE_AUTH_TOKEN",
] as const;

describe("npmEnvForIsolatedHome", () => {
	const saved = new Map<string, string | undefined>();

	const setEnv = (key: string, value: string | undefined) => {
		if (!saved.has(key)) {
			saved.set(key, process.env[key]);
		}
		if (value === undefined) {
			delete process.env[key];
		} else {
			process.env[key] = value;
		}
	};

	afterEach(() => {
		for (const [key, value] of saved) {
			if (value === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = value;
			}
		}
		saved.clear();
	});

	it("defaults npm_config_cache to ~/.npm when unset", () => {
		for (const key of ENV_KEYS) setEnv(key, undefined);

		const env = npmEnvForIsolatedHome();

		expect(env.npm_config_cache).toBe(join(homedir(), ".npm"));
	});

	it("preserves an explicit NPM_CONFIG_CACHE without overwriting it", () => {
		setEnv("npm_config_cache", undefined);
		setEnv("NPM_CONFIG_CACHE", "/custom/npm-cache");

		const env = npmEnvForIsolatedHome();

		expect(env.NPM_CONFIG_CACHE).toBe("/custom/npm-cache");
		expect(env.npm_config_cache).toBeUndefined();
	});

	it("forwards registry auth variables", () => {
		setEnv("NODE_AUTH_TOKEN", "test-token");
		setEnv("npm_config_userconfig", "/custom/.npmrc");

		const env = npmEnvForIsolatedHome();

		expect(env.NODE_AUTH_TOKEN).toBe("test-token");
		expect(env.npm_config_userconfig).toBe("/custom/.npmrc");
	});
});
