import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";
import { afterEach, describe, expect, test } from "vitest";
import { getErrorAnalyticsEventProperties } from "../analytics.js";
import { matchErrorCode } from "../errors.js";
import { initEndProperties } from "../init/funnel.js";
import {
	activeReleaseSetting,
	decideReleaseAge,
	NpmReleaseAgeError,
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

	test("follows npm precedence when both before and min-release-age are set", () => {
		// Within the same source, `before` takes precedence over `min-release-age`.
		expect(
			releaseCutoff(
				NOW,
				npmConfig("11.16.0", {
					before: new Date(NOW - 3 * DAY),
					minReleaseAge: 14,
				}),
			),
		).toBe(CUTOFF);
		expect(
			releaseCutoff(
				NOW,
				npmConfig("11.16.0", {
					before: new Date(NOW - 30 * DAY),
					minReleaseAge: 3,
				}),
			),
		).toBe(NOW - 30 * DAY);
		// Across sources, a higher-priority `min-release-age` overrides a lower-priority `before`.
		expect(
			releaseCutoff(
				NOW,
				npmConfig("11.16.0", {
					before: new Date(NOW - 30 * DAY),
					minReleaseAge: 3,
				}),
				{ activeSetting: "min-release-age" },
			),
		).toBe(CUTOFF);
		expect(
			releaseCutoff(
				NOW,
				npmConfig("11.16.0", {
					before: new Date(NOW - 3 * DAY),
					minReleaseAge: 14,
				}),
				{ activeSetting: "min-release-age" },
			),
		).toBe(NOW - 14 * DAY);
	});
});

describe("activeReleaseSetting", () => {
	test("picks the higher-priority npm config source and prefers before within a source", () => {
		expect(
			activeReleaseSetting(`
; "user" config from /home/.npmrc

before = "2026-01-01T00:00:00.000Z"

; "env" config from environment

min-release-age = 3

; node bin location = /usr/bin/node
; "publishConfig" from /repo/package.json
before = "2020-01-01T00:00:00.000Z"
`),
		).toBe("min-release-age");

		expect(
			activeReleaseSetting(`
; "user" config from /home/.npmrc

min-release-age = 14
; before = "2026-01-01T00:00:00.000Z" ; overridden by project

; "project" config from /repo/.npmrc

before = "2026-06-12T00:00:00.000Z"
`),
		).toBe("before");

		expect(
			activeReleaseSetting(`
; "user" config from /home/.npmrc

before = "2026-06-12T00:00:00.000Z"
min-release-age = 14
`),
		).toBe("before");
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
		// npm before 11.10 ignores `min-release-age`, so a looser value must not relax `before`.
		expect(
			decideReleaseAge(
				NOW,
				npmConfig("10.9.11", {
					before: new Date(NOW - 30 * DAY),
					minReleaseAge: 3,
				}),
			),
		).toEqual({
			kind: "flag",
			flag: `--before=${new Date(NOW - 30 * DAY).toISOString()}`,
		});
	});

	test.each([
		["11.13.0", {}],
		["11.14.1", {}],
		["11.14.1", { minReleaseAge: 3 }],
		["11.16.0", {}],
		["11.16.0", { offline: "undefined" }],
		["11.16.0", { minReleaseAge: 3 }],
		["11.16.0", { before: new Date(NOW - 3 * DAY) }],
		["11.16.0", { before: new Date(NOW - 3 * DAY), minReleaseAge: 14 }],
	])("passes --min-release-age=7 on npm %s with %o", (version, settings) => {
		expect(releaseAgeFlag(NOW, npmConfig(version, settings))).toBe(
			"--min-release-age=7",
		);
	});

	test.each([
		["11.10.0", { before: new Date(NOW - 14 * DAY) }],
		["11.13.0", { before: new Date(NOW - 14 * DAY) }],
		["11.14.1", { minReleaseAge: 14 }],
		["11.16.0", { minReleaseAge: 7 }],
		["11.16.0", { minReleaseAge: 14 }],
		["11.16.0", { before: new Date(NOW - 30 * DAY) }],
		["11.16.0", { before: new Date(NOW - 30 * DAY), minReleaseAge: 3 }],
	])("passes no flag on npm %s with %o", (version, settings) => {
		expect(
			releaseAgeFlag(NOW, npmConfig(version, settings)),
		).toBeUndefined();
	});

	test("requests precedence resolution only when before and min-release-age disagree on the 7-day floor", () => {
		expect(
			decideReleaseAge(
				NOW,
				npmConfig("11.16.0", {
					before: new Date(NOW - 30 * DAY),
					minReleaseAge: 3,
				}),
			),
		).toEqual({ kind: "resolve-precedence" });
		expect(
			decideReleaseAge(
				NOW,
				npmConfig("11.16.0", {
					before: new Date(NOW - 30 * DAY),
					minReleaseAge: 14,
				}),
			),
		).toEqual({ kind: "flag", flag: undefined });
		expect(
			decideReleaseAge(
				NOW,
				npmConfig("11.16.0", {
					before: new Date(NOW - 2 * DAY),
					minReleaseAge: 3,
				}),
			),
		).toEqual({ kind: "flag", flag: "--min-release-age=7" });
	});

	test("probes npm 11.10–11.14 when before is looser than 7 days", () => {
		// npm 11.10 through 11.13 report an `.npmrc` `min-release-age=3` as a 3-day `before`.
		const cfg = npmConfig("11.13.0", { before: new Date(NOW - 3 * DAY) });
		expect(decideReleaseAge(NOW, cfg)).toEqual({
			kind: "probe-min-release-age",
			candidate: "--min-release-age=7",
			fallback: `--before=${new Date(CUTOFF).toISOString()}`,
		});
		expect(releaseAgeFlag(NOW, cfg, { minReleaseAgeAllowed: true })).toBe(
			"--min-release-age=7",
		);
		expect(releaseAgeFlag(NOW, cfg, { minReleaseAgeAllowed: false })).toBe(
			`--before=${new Date(CUTOFF).toISOString()}`,
		);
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

	test("fails when npm prints no version without leaking config output into telemetry", () => {
		const rawOutput =
			"before=null\nmin-release-age=null\nuserconfig=/Users/alice/.npmrc\n";
		let caught: unknown;
		try {
			releaseAgeFlag(NOW, rawOutput);
		} catch (error) {
			caught = error;
		}
		if (!(caught instanceof NpmReleaseAgeError)) {
			throw new Error(
				`expected NpmReleaseAgeError, got ${String(caught)}`,
			);
		}
		expect(caught.message).toBe(
			"Could not read npm's release settings: `npm config get npm-version offline before min-release-age` printed no npm-version.",
		);
		expect(caught.diagnostic).toContain("/Users/alice/.npmrc");

		const errCode = matchErrorCode(caught.message);
		expect(errCode).toBe("SKILLS_CLI_FAILED");
		const cliError = getErrorAnalyticsEventProperties(caught, errCode);
		expect(cliError.message).not.toContain("/Users/alice/.npmrc");
		expect(cliError.stack).not.toContain("/Users/alice/.npmrc");
		const initEnd = initEndProperties({
			initRunId: "run-1",
			mode: null,
			agentSetup: "skills",
			agentsInstalled: ["cursor"],
			toolingInstalled: [],
			link: null,
			config: null,
			services: null,
			outcome: "error",
			errors: [{ step: "skills", error: caught }],
			exitError: caught,
		});
		expect(initEnd.error_code).toBe("SKILLS_CLI_FAILED");
		expect(initEnd.error_message).not.toContain("/Users/alice/.npmrc");
	});
});

describe("npxReleaseAgeFlag with real npm", { timeout: 30_000 }, () => {
	const dirs: string[] = [];

	afterEach(() => {
		for (const dir of dirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	const npmHome = (npmrc = "") => {
		const home = mkdtempSync(join(tmpdir(), "neon-release-age-"));
		dirs.push(home);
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

	const installedNpmMajorMinor = async (): Promise<[number, number]> => {
		const { stdout } = await execa("npm", ["--version"]);
		const match = /^(\d+)\.(\d+)\./.exec(stdout.trim());
		if (!match) {
			throw new Error(`unexpected npm --version output: ${stdout}`);
		}
		return [Number(match[1]), Number(match[2])];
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

	test("reads real npm config and chooses the right release-age flag", async () => {
		const [major, minor] = await installedNpmMajorMinor();
		if (major < 11 || (major === 11 && minor < 10)) {
			expect(
				await daysBefore(() => npxReleaseAgeFlag(npmHome())),
			).toBeCloseTo(7, 3);
			expect(
				await daysBefore(() =>
					npxReleaseAgeFlag(npmHome("min-release-age=20\n")),
				),
			).toBeCloseTo(20, 3);
			await expect(
				npxReleaseAgeFlag(npmHome("before=2026-01-01T00:00:00.000Z\n")),
			).resolves.toBe("--before=2026-01-01T00:00:00.000Z");
			return;
		}
		await expect(npxReleaseAgeFlag(npmHome())).resolves.toBe(
			"--min-release-age=7",
		);
		await expect(
			npxReleaseAgeFlag(npmHome("min-release-age=20\n")),
		).resolves.toBeUndefined();
		await expect(
			npxReleaseAgeFlag(npmHome("before=2026-01-01T00:00:00.000Z\n")),
		).resolves.toBeUndefined();
		await expect(
			npxReleaseAgeFlag(npmHome("min-release-age=3\n")),
		).resolves.toBe("--min-release-age=7");
	});

	test("reads workspace-root settings inside an npm workspace member", async () => {
		const { env } = npmHome();
		const root = mkdtempSync(join(tmpdir(), "neon-ws-root-"));
		dirs.push(root);
		writeFileSync(
			join(root, "package.json"),
			JSON.stringify({ name: "ws-root", workspaces: ["apps/*"] }),
		);
		const member = join(root, "apps", "web");
		mkdirSync(member, { recursive: true });
		writeFileSync(
			join(member, "package.json"),
			JSON.stringify({ name: "web" }),
		);
		writeFileSync(join(root, ".npmrc"), "min-release-age=20\n");

		const [major, minor] = await installedNpmMajorMinor();
		if (major < 11 || (major === 11 && minor < 10)) {
			expect(
				await daysBefore(() => npxReleaseAgeFlag({ cwd: member, env })),
			).toBeCloseTo(20, 3);
		} else {
			await expect(
				npxReleaseAgeFlag({ cwd: member, env }),
			).resolves.toBeUndefined();
		}

		// Also succeeds when `.npmrc` sets `workspaces=true`, `workspace=web`, or `workspace[]=web`.
		writeFileSync(
			join(root, ".npmrc"),
			"workspaces=true\nworkspace=web\nworkspace[]=web\nmin-release-age=20\n",
		);
		if (major < 11 || (major === 11 && minor < 10)) {
			expect(
				await daysBefore(() =>
					npxReleaseAgeFlag({
						cwd: root,
						env: { ...env, npm_config_workspace: "web" },
					}),
				),
			).toBeCloseTo(20, 3);
		} else {
			await expect(
				npxReleaseAgeFlag({
					cwd: root,
					env: { ...env, npm_config_workspace: "web" },
				}),
			).resolves.toBeUndefined();
		}

		// Also succeeds when user-level `.npmrc` sets `workspace=web` alongside release settings.
		writeFileSync(join(root, ".npmrc"), "");
		const userWs = npmHome("workspace=web\nmin-release-age=20\n");
		if (major < 11 || (major === 11 && minor < 10)) {
			expect(
				await daysBefore(() =>
					npxReleaseAgeFlag({ cwd: member, env: userWs.env }),
				),
			).toBeCloseTo(20, 3);
		} else {
			await expect(
				npxReleaseAgeFlag({ cwd: member, env: userWs.env }),
			).resolves.toBeUndefined();
		}

		// Preserves npm's default globalconfig (from prefix/etc/npmrc) without NPM_CONFIG_GLOBALCONFIG.
		const globalPrefix = mkdtempSync(join(tmpdir(), "neon-global-prefix-"));
		dirs.push(globalPrefix);
		mkdirSync(join(globalPrefix, "etc"), { recursive: true });
		writeFileSync(
			join(globalPrefix, "etc", "npmrc"),
			"min-release-age=20\n",
		);
		const { npm_config_globalconfig: _, ...envWithoutGlobalConfig } = env;
		const globalEnv = {
			...envWithoutGlobalConfig,
			npm_config_prefix: globalPrefix,
		};
		// Both retry 1 (`workspaces=true`) and retry 2 (`workspace=web`) must keep globalconfig.
		writeFileSync(join(root, ".npmrc"), "workspaces=true\n");
		if (major < 11 || (major === 11 && minor < 10)) {
			expect(
				await daysBefore(() =>
					npxReleaseAgeFlag({ cwd: member, env: globalEnv }),
				),
			).toBeCloseTo(20, 3);
		} else {
			await expect(
				npxReleaseAgeFlag({ cwd: member, env: globalEnv }),
			).resolves.toBeUndefined();
		}
		writeFileSync(join(root, ".npmrc"), "workspace=web\n");
		if (major < 11 || (major === 11 && minor < 10)) {
			expect(
				await daysBefore(() =>
					npxReleaseAgeFlag({ cwd: member, env: globalEnv }),
				),
			).toBeCloseTo(20, 3);
		} else {
			await expect(
				npxReleaseAgeFlag({ cwd: member, env: globalEnv }),
			).resolves.toBeUndefined();
		}
		// Also succeeds when the default globalconfig itself sets `workspace=web`.
		writeFileSync(join(root, ".npmrc"), "");
		writeFileSync(
			join(globalPrefix, "etc", "npmrc"),
			"workspace=web\nmin-release-age=20\n",
		);
		if (major < 11 || (major === 11 && minor < 10)) {
			expect(
				await daysBefore(() =>
					npxReleaseAgeFlag({ cwd: member, env: globalEnv }),
				),
			).toBeCloseTo(20, 3);
		} else {
			await expect(
				npxReleaseAgeFlag({ cwd: member, env: globalEnv }),
			).resolves.toBeUndefined();
		}

		// Preserves user-level `prefix` and `globalconfig` paths (without env overrides).
		const customGlobal = mkdtempSync(join(tmpdir(), "neon-custom-global-"));
		dirs.push(customGlobal);
		const customGlobalFile = join(customGlobal, "custom-global-npmrc");
		writeFileSync(customGlobalFile, "min-release-age=20\n");

		const userPrefixHome = npmHome(
			`workspace=web\nprefix=${globalPrefix}\n`,
		);
		const { npm_config_globalconfig: _g1, ...userPrefixEnv } =
			userPrefixHome.env;
		if (major < 11 || (major === 11 && minor < 10)) {
			expect(
				await daysBefore(() =>
					npxReleaseAgeFlag({ cwd: member, env: userPrefixEnv }),
				),
			).toBeCloseTo(20, 3);
		} else {
			await expect(
				npxReleaseAgeFlag({ cwd: member, env: userPrefixEnv }),
			).resolves.toBeUndefined();
		}

		const userGlobalHome = npmHome(
			`workspace=web\nglobalconfig=${customGlobalFile}\n`,
		);
		const { npm_config_globalconfig: _g2, ...userGlobalEnv } =
			userGlobalHome.env;
		if (major < 11 || (major === 11 && minor < 10)) {
			expect(
				await daysBefore(() =>
					npxReleaseAgeFlag({ cwd: member, env: userGlobalEnv }),
				),
			).toBeCloseTo(20, 3);
		} else {
			await expect(
				npxReleaseAgeFlag({ cwd: member, env: userGlobalEnv }),
			).resolves.toBeUndefined();
		}

		// Preserves relative NPM_CONFIG_USERCONFIG and relative `globalconfig=`/`prefix=` in
		// user `.npmrc` resolved against the caller's cwd during workspace retries.
		writeFileSync(join(root, ".npmrc"), "");
		writeFileSync(join(member, "npm-ci-config"), "min-release-age=20\n");
		const relativeEnv = {
			...env,
			npm_config_userconfig: "./npm-ci-config",
		};
		if (major < 11 || (major === 11 && minor < 10)) {
			expect(
				await daysBefore(() =>
					npxReleaseAgeFlag({ cwd: member, env: relativeEnv }),
				),
			).toBeCloseTo(20, 3);
		} else {
			await expect(
				npxReleaseAgeFlag({ cwd: member, env: relativeEnv }),
			).resolves.toBeUndefined();
		}

		writeFileSync(join(member, "team.npmrc"), "min-release-age=20\n");
		const relativeUserGlobal = npmHome("globalconfig=./team.npmrc\n");
		const { npm_config_globalconfig: _g3, ...relativeUserGlobalEnv } =
			relativeUserGlobal.env;
		if (major < 11 || (major === 11 && minor < 10)) {
			expect(
				await daysBefore(() =>
					npxReleaseAgeFlag({
						cwd: member,
						env: relativeUserGlobalEnv,
					}),
				),
			).toBeCloseTo(20, 3);
		} else {
			await expect(
				npxReleaseAgeFlag({
					cwd: member,
					env: relativeUserGlobalEnv,
				}),
			).resolves.toBeUndefined();
		}

		mkdirSync(join(member, "rel-prefix", "etc"), { recursive: true });
		writeFileSync(
			join(member, "rel-prefix", "etc", "npmrc"),
			"min-release-age=20\n",
		);
		const relativeUserPrefix = npmHome("prefix=./rel-prefix\n");
		const { npm_config_globalconfig: _g4, ...relativeUserPrefixEnv } =
			relativeUserPrefix.env;
		if (major < 11 || (major === 11 && minor < 10)) {
			expect(
				await daysBefore(() =>
					npxReleaseAgeFlag({
						cwd: member,
						env: relativeUserPrefixEnv,
					}),
				),
			).toBeCloseTo(20, 3);
		} else {
			await expect(
				npxReleaseAgeFlag({
					cwd: member,
					env: relativeUserPrefixEnv,
				}),
			).resolves.toBeUndefined();
		}

		// Preserves bare `offline` (INI boolean shorthand) in `.npmrc` during workspace retries.
		writeFileSync(join(root, ".npmrc"), "workspace=web\noffline\n");
		await expect(
			npxReleaseAgeFlag({ cwd: member, env }),
		).resolves.toBeUndefined();
	});

	test("honors npm cross-source precedence between before and min-release-age", async () => {
		const [major, minor] = await installedNpmMajorMinor();
		if (major < 11 || (major === 11 && minor < 15)) {
			return;
		}
		const thirtyDaysAgo = new Date(Date.now() - 30 * DAY).toISOString();
		const threeDaysAgo = new Date(Date.now() - 3 * DAY).toISOString();

		// User `before` 30 days ago + env `min-release-age=3` resolves at 3 days in npm;
		// enforce the 7-day floor even when `npm_config_json=true` is set.
		const looserEnv = npmHome(`before=${thirtyDaysAgo}\n`);
		await expect(
			npxReleaseAgeFlag({
				cwd: looserEnv.cwd,
				env: {
					...looserEnv.env,
					npm_config_min_release_age: "3",
					npm_config_json: "true",
				},
			}),
		).resolves.toBe("--min-release-age=7");

		// User `before` 30 days ago + env `min-release-age=0` clears `before` in npm;
		// enforce the 7-day floor.
		await expect(
			npxReleaseAgeFlag({
				cwd: looserEnv.cwd,
				env: { ...looserEnv.env, npm_config_min_release_age: "0" },
			}),
		).resolves.toBe("--min-release-age=7");

		// User `before` 3 days ago + env `min-release-age=14` resolves at 14 days in npm;
		// pass no flag so npm keeps the stricter 14-day policy.
		const stricterEnv = npmHome(`before=${threeDaysAgo}\n`);
		await expect(
			npxReleaseAgeFlag({
				cwd: stricterEnv.cwd,
				env: { ...stricterEnv.env, npm_config_min_release_age: "14" },
			}),
		).resolves.toBeUndefined();
	});

	test("keeps npm stderr diagnostics out of CLI Error and cli_init_end telemetry", async () => {
		const { cwd, env } = npmHome();
		const fakeBin = mkdtempSync(join(tmpdir(), "neon-fake-npm-"));
		dirs.push(fakeBin);
		const fakeNpm = join(fakeBin, "npm");
		writeFileSync(
			fakeNpm,
			`#!/bin/sh\necho "npm error code EACCES /Users/alice/private/.npmrc" >&2\nexit 1\n`,
		);
		chmodSync(fakeNpm, 0o755);

		let caught: unknown;
		try {
			await npxReleaseAgeFlag({
				cwd,
				env: { ...env, PATH: `${fakeBin}:${env.PATH}` },
			});
		} catch (error) {
			caught = error;
		}
		if (!(caught instanceof NpmReleaseAgeError)) {
			throw new Error(
				`expected NpmReleaseAgeError, got ${String(caught)}`,
			);
		}
		expect(caught.message).toBe(
			"Could not read npm's release settings with `npm config get npm-version offline before min-release-age`.",
		);
		expect(caught.diagnostic).toContain("/Users/alice/private/.npmrc");

		const errCode = matchErrorCode(caught.message);
		expect(errCode).toBe("SKILLS_CLI_FAILED");
		const cliError = getErrorAnalyticsEventProperties(caught, errCode);
		expect(cliError.message).not.toContain("/Users/alice/private/.npmrc");
		expect(cliError.stack).not.toContain("/Users/alice/private/.npmrc");
		const initEnd = initEndProperties({
			initRunId: "run-2",
			mode: null,
			agentSetup: "skills",
			agentsInstalled: ["cursor"],
			toolingInstalled: [],
			link: null,
			config: null,
			services: null,
			outcome: "error",
			errors: [{ step: "skills", error: caught }],
			exitError: caught,
		});
		expect(initEnd.error_code).toBe("SKILLS_CLI_FAILED");
		expect(initEnd.error_message).not.toContain(
			"/Users/alice/private/.npmrc",
		);
	});

	test.each([
		"true",
		"1",
	])("passes no flag when npm offline is %s", async (offline) => {
		const { cwd, env } = npmHome();
		await expect(
			npxReleaseAgeFlag({
				cwd,
				env: { ...env, npm_config_offline: offline },
			}),
		).resolves.toBeUndefined();
	});
});
