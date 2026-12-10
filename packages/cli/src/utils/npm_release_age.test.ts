import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { pinnedNpmBin } from "../test_utils/npm_versions.js";
import {
	npxReleaseAgeFlag,
	releaseAgeFlag,
	releaseCutoff,
} from "./npm_release_age.js";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-06-15T12:00:00.000Z");
const CUTOFF = NOW - 7 * DAY;
const NO_NPM_LIMITS = "before=null\nmin-release-age=null\n";

const npmConfig = (
	version: string,
	settings: { offline?: string; before?: Date; minReleaseAge?: number } = {},
): string =>
	[
		`npm-version=${version}`,
		`offline=${settings.offline ?? "false"}`,
		`before=${settings.before?.toString() ?? "null"}`,
		`min-release-age=${settings.minReleaseAge ?? "null"}`,
	].join("\n");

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

describe("releaseAgeFlag", () => {
	test("passes --before with the cutoff on npm before 11.10", () => {
		expect(releaseAgeFlag(NOW, npmConfig("10.9.4"))).toBe(
			`--before=${new Date(CUTOFF).toISOString()}`,
		);
		expect(
			releaseAgeFlag(NOW, npmConfig("11.9.0", { minReleaseAge: 14 })),
		).toBe(`--before=${new Date(NOW - 14 * DAY).toISOString()}`);
	});

	test.each([
		["11.13.0", {}],
		["11.14.1", {}],
		["11.16.0", { minReleaseAge: 3 }],
		["11.16.0", { before: new Date(NOW - 3 * DAY) }],
	])("passes --min-release-age=7 on npm %s with %o", (version, settings) => {
		expect(releaseAgeFlag(NOW, npmConfig(version, settings))).toBe(
			"--min-release-age=7",
		);
	});

	// npm 11.10 through 11.13 print an .npmrc min-release-age as the before date it implies.
	test.each([
		["11.10.0", { before: new Date(NOW - 3 * DAY) }],
		["11.13.0", { before: new Date(NOW - 14 * DAY) }],
		["11.14.1", { before: new Date(NOW - 3 * DAY), minReleaseAge: 3 }],
		["11.16.0", { minReleaseAge: 14 }],
		["11.16.0", { before: new Date(NOW - 30 * DAY) }],
	])("passes no flag on npm %s with %o", (version, settings) => {
		expect(
			releaseAgeFlag(NOW, npmConfig(version, settings)),
		).toBeUndefined();
	});

	test.each([
		"true",
		"1",
	])("passes no flag when npm offline is %s", (offline) => {
		expect(
			releaseAgeFlag(NOW, npmConfig("10.9.4", { offline })),
		).toBeUndefined();
		expect(
			releaseAgeFlag(NOW, npmConfig("11.13.0", { offline })),
		).toBeUndefined();
	});

	test("fails when npm prints no version", () => {
		expect(() => releaseAgeFlag(NOW, NO_NPM_LIMITS)).toThrow(
			/Could not read npm's release settings: `npm config get npm-version offline before min-release-age` printed no npm-version/,
		);
	});
});

describe("npxReleaseAgeFlag with real npm", { timeout: 30_000 }, () => {
	const dirs: string[] = [];

	afterEach(() => {
		for (const dir of dirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	const npmHome = (version: "10.9" | "11.13", npmrc = "") => {
		const home = mkdtempSync(join(tmpdir(), "neon-release-age-"));
		const bin = pinnedNpmBin(version);
		dirs.push(home, bin);
		const userconfig = join(home, ".npmrc");
		const globalconfig = join(home, "global-npmrc");
		writeFileSync(userconfig, npmrc);
		writeFileSync(globalconfig, "");
		const env = {
			PATH: `${bin}:${process.env.PATH ?? ""}`,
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
		const flag = await run();
		const end = Date.now();
		const cutoff = flag?.replace(/^--before=/, "");
		if (cutoff === undefined || cutoff === flag) {
			throw new Error(`expected --before=<date>, got ${flag}`);
		}
		const at = Date.parse(cutoff);
		expect(new Date(at).toISOString()).toBe(cutoff);
		return (start + end) / 2 / DAY - at / DAY;
	};

	test("npm 10.9: --before 7 days ago, or earlier for a longer setting", async () => {
		expect(
			await daysBefore(() => npxReleaseAgeFlag(npmHome("10.9"))),
		).toBeCloseTo(7, 3);
		expect(
			await daysBefore(() =>
				npxReleaseAgeFlag(npmHome("10.9", "min-release-age=20\n")),
			),
		).toBeCloseTo(20, 3);
		await expect(
			npxReleaseAgeFlag(
				npmHome("10.9", "before=2026-01-01T00:00:00.000Z\n"),
			),
		).resolves.toBe("--before=2026-01-01T00:00:00.000Z");
	});

	test("npm 11.13: --min-release-age=7 unless .npmrc sets a release age", async () => {
		await expect(npxReleaseAgeFlag(npmHome("11.13"))).resolves.toBe(
			"--min-release-age=7",
		);
		await expect(
			npxReleaseAgeFlag(npmHome("11.13", "min-release-age=3\n")),
		).resolves.toBeUndefined();
		await expect(
			npxReleaseAgeFlag(npmHome("11.13", "min-release-age=14\n")),
		).resolves.toBeUndefined();
		await expect(
			npxReleaseAgeFlag(
				npmHome("11.13", "before=2026-01-01T00:00:00.000Z\n"),
			),
		).resolves.toBeUndefined();
	});

	test.each([
		"true",
		"1",
	])("passes no flag when npm offline is %s", async (offline) => {
		for (const version of ["10.9", "11.13"] as const) {
			const { cwd, env } = npmHome(version);
			await expect(
				npxReleaseAgeFlag({
					cwd,
					env: { ...env, npm_config_offline: offline },
				}),
			).resolves.toBeUndefined();
		}
	});
});
