import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { npxReleaseCutoff, releaseCutoff } from "./npm_release_age.js";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-06-15T12:00:00.000Z");
const CUTOFF = NOW - 7 * DAY;
const NO_NPM_LIMITS = "before=null\nmin-release-age=null\n";

describe("releaseCutoff", () => {
	test("is 7 days ago when npm sets no limit", () => {
		expect(releaseCutoff(NOW, NO_NPM_LIMITS)).toBe(CUTOFF);
		expect(
			releaseCutoff(NOW, "before=null\nmin-release-age=undefined\n"),
		).toBe(CUTOFF);
	});

	test("takes npm's min-release-age when it is longer", () => {
		expect(releaseCutoff(NOW, "before=null\nmin-release-age=14\n")).toBe(
			NOW - 14 * DAY,
		);
		expect(releaseCutoff(NOW, "before=null\nmin-release-age=3\n")).toBe(
			CUTOFF,
		);
	});

	test("takes npm's before when it is earlier", () => {
		const before = new Date(NOW - 30 * DAY);
		expect(
			releaseCutoff(
				NOW,
				`before=${before.toString()}\r\nmin-release-age=null\r\n`,
			),
		).toBe(before.getTime());
		expect(
			releaseCutoff(
				NOW,
				`before=${new Date(NOW - DAY).toString()}\nmin-release-age=null\n`,
			),
		).toBe(CUTOFF);
	});
});

describe("npxReleaseCutoff with real npm", { timeout: 30_000 }, () => {
	const homes: string[] = [];

	afterEach(() => {
		for (const home of homes.splice(0)) {
			rmSync(home, { recursive: true, force: true });
		}
	});

	const npmHome = (npmrc = "") => {
		const home = mkdtempSync(join(tmpdir(), "neon-release-age-"));
		homes.push(home);
		const userconfig = join(home, ".npmrc");
		const globalconfig = join(home, "global-npmrc");
		writeFileSync(userconfig, npmrc);
		writeFileSync(globalconfig, "");
		const env = {
			PATH: process.env.PATH ?? "",
			HOME: home,
			npm_config_cache: join(home, "cache"),
			npm_config_userconfig: userconfig,
			npm_config_globalconfig: globalconfig,
			npm_config_update_notifier: "false",
		};
		return { cwd: home, env };
	};

	const daysBefore = async (
		run: () => Promise<string | undefined>,
	): Promise<number> => {
		const start = Date.now();
		const cutoff = await run();
		const end = Date.now();
		if (cutoff === undefined) {
			throw new Error("expected a cutoff");
		}
		const at = Date.parse(cutoff);
		expect(new Date(at).toISOString()).toBe(cutoff);
		return (start + end) / 2 / DAY - at / DAY;
	};

	test("is 7 days ago with npm's defaults", async () => {
		const days = await daysBefore(() => npxReleaseCutoff(npmHome()));
		expect(days).toBeCloseTo(7, 3);
	});

	test("keeps a longer min-release-age from npm config", async () => {
		const { cwd, env } = npmHome();
		const days = await daysBefore(() =>
			npxReleaseCutoff({
				cwd,
				env: { ...env, npm_config_min_release_age: "20" },
			}),
		);
		expect(days).toBeCloseTo(20, 3);
	});

	test("keeps an earlier before from .npmrc", async () => {
		await expect(
			npxReleaseCutoff(npmHome("before=2026-01-01T00:00:00.000Z\n")),
		).resolves.toBe("2026-01-01T00:00:00.000Z");
	});

	test.each([
		"true",
		"1",
	])("is undefined when npm offline is %s", async (offline) => {
		const { cwd, env } = npmHome();
		await expect(
			npxReleaseCutoff({
				cwd,
				env: { ...env, npm_config_offline: offline },
			}),
		).resolves.toBeUndefined();
	});

	test("sets a cutoff when npm offline is false", async () => {
		const { cwd, env } = npmHome();
		const days = await daysBefore(() =>
			npxReleaseCutoff({
				cwd,
				env: { ...env, npm_config_offline: "false" },
			}),
		);
		expect(days).toBeCloseTo(7, 3);
	});
});
