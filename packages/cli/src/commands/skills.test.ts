import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import strip from "strip-ansi";
import { afterEach, describe, expect } from "vitest";

import pkg from "../pkg.js";
import {
	AGENT_SKILLS_SOURCE,
	defaultSkillEntries,
	NEON_SKILL_CATALOG,
	PLATFORMS_SKILLS_SOURCE,
} from "../skills/catalog.js";
import { skillsInstallableAgents } from "../skills/targets.js";
import { test } from "../test_utils/fixtures";

const defaultSkillIds = defaultSkillEntries().map((entry) => entry.skill);

const skillArgv = (ids: readonly string[]): string[] =>
	ids.flatMap((id) => ["--skill", id]);

const DAY_MS = 24 * 60 * 60 * 1000;
const NPM_CONFIG = [
	"config",
	"get",
	"npm-version",
	"offline",
	"before",
	"min-release-age",
];
const BEFORE = expect.stringMatching(
	/^--before=\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
);

/** How many days before `ranAt` the `--before=<date>` npx argument is. */
const daysBefore = (arg: unknown, ranAt: number): number => {
	if (typeof arg !== "string" || !arg.startsWith("--before=")) {
		throw new Error(`expected --before=<date>, got ${String(arg)}`);
	}
	return (ranAt - Date.parse(arg.slice("--before=".length))) / DAY_MS;
};

const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

function scratch(opts: { projectCursor?: boolean } = {}): {
	home: string;
	cwd: string;
	bin: string;
	argvFile: string;
	envFile: string;
} {
	const home = mkdtempSync(join(tmpdir(), "neon-skills-home-"));
	const cwd = mkdtempSync(join(tmpdir(), "neon-skills-cwd-"));
	const bin = mkdtempSync(join(tmpdir(), "neon-skills-bin-"));
	dirs.push(home, cwd, bin);
	const argvFile = join(bin, "argv.json");
	const envFile = join(bin, "env.json");
	writeFileSync(
		join(bin, "npx"),
		`#!/usr/bin/env node
const { readFileSync, writeFileSync } = require("node:fs");
const argvFile = process.env.SKILLS_ARGV_FILE;
let all = [];
try {
  const parsed = JSON.parse(readFileSync(argvFile, "utf8"));
  all = Array.isArray(parsed) && parsed.every((item) => Array.isArray(item))
    ? parsed
    : [parsed];
} catch {}
all.push(process.argv.slice(2));
writeFileSync(argvFile, JSON.stringify(all));
writeFileSync(process.env.SKILLS_ENV_FILE, JSON.stringify({
  cwd: process.cwd(),
  hasDisable: Object.prototype.hasOwnProperty.call(process.env, "DISABLE_TELEMETRY"),
  hasDnt: Object.prototype.hasOwnProperty.call(process.env, "DO_NOT_TRACK"),
  hasNeonKey: Object.prototype.hasOwnProperty.call(process.env, "NEON_API_KEY"),
}));
if (process.env.SKILLS_CHILD_STDOUT) {
  process.stdout.write(process.env.SKILLS_CHILD_STDOUT);
}
if (process.env.SKILLS_CHILD_STDERR) {
  process.stderr.write(process.env.SKILLS_CHILD_STDERR);
}
if (process.env.SKILLS_CHILD_EXIT) {
  process.exit(Number(process.env.SKILLS_CHILD_EXIT));
}
`,
	);
	chmodSync(join(bin, "npx"), 0o755);
	writeFileSync(
		join(bin, "npm"),
		`#!/usr/bin/env node
const { appendFileSync } = require("node:fs");
const args = process.argv.slice(2);
appendFileSync(process.env.SKILLS_NPM_ARGV_FILE, JSON.stringify(args) + "\\n");
if (process.env.SKILLS_NPM_EXIT) {
  process.stderr.write(process.env.SKILLS_NPM_STDERR ?? "");
  process.exit(Number(process.env.SKILLS_NPM_EXIT));
}
process.stdout.write(process.env.SKILLS_NPM_CONFIG);
`,
	);
	chmodSync(join(bin, "npm"), 0o755);
	if (opts.projectCursor !== false) {
		mkdirSync(join(cwd, ".cursor"));
	}
	return { home, cwd, bin, argvFile, envFile };
}

const npmCalls = (bin: string): unknown[] =>
	readFileSync(join(bin, "npm-argv.jsonl"), "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));

function runOptions(
	home: string,
	cwd: string,
	bin: string,
	extra: Record<string, string> = {},
) {
	return {
		cwd,
		env: {
			HOME: home,
			CI: "true",
			PATH: `${bin}:${join(process.cwd(), "mocks/bin")}:${process.env.PATH}`,
			SKILLS_ARGV_FILE: join(bin, "argv.json"),
			SKILLS_ENV_FILE: join(bin, "env.json"),
			SKILLS_NPM_ARGV_FILE: join(bin, "npm-argv.jsonl"),
			SKILLS_NPM_CONFIG:
				"npm-version=10.9.4\noffline=false\nbefore=null\nmin-release-age=null\n",
			DISABLE_TELEMETRY: "1",
			DO_NOT_TRACK: "1",
			NEON_API_KEY: "should-not-leak",
			...extra,
		},
		snapshot: false as const,
		apiKey: false as const,
		output: "json" as const,
	};
}

describe("neon skills", () => {
	test("installs default skills into detected project agents", async ({
		testCliCommand,
	}) => {
		const { home, cwd, bin, argvFile, envFile } = scratch();
		const { stdout } = await testCliCommand(
			["skills", "-y"],
			runOptions(home, cwd, bin),
		);
		const rows = JSON.parse(stdout);
		expect(rows).toEqual([
			{
				scope: "this directory",
				skills: defaultSkillIds.join(", "),
				agents: "cursor",
				status: "installed",
			},
		]);
		expect(JSON.parse(readFileSync(argvFile, "utf8"))).toEqual([
			[
				"-y",
				BEFORE,
				"skills@latest",
				"add",
				"neondatabase/agent-skills",
				...skillArgv(defaultSkillIds),
				"--agent",
				"cursor",
				"-y",
				"--metadata",
				JSON.stringify({
					origin: "neon-cli",
					command: "skills",
					version: pkg.version,
				}),
			],
		]);
		expect(JSON.parse(readFileSync(argvFile, "utf8"))).toHaveLength(1);
		expect(JSON.parse(readFileSync(envFile, "utf8"))).toMatchObject({
			cwd: realpathSync(cwd),
			hasDisable: false,
			hasDnt: false,
			hasNeonKey: false,
		});
	});

	test("installs into the host CLI agent when the project has no folders", async ({
		testCliCommand,
	}) => {
		const { home, cwd, bin, argvFile } = scratch({
			projectCursor: false,
		});
		const { stdout } = await testCliCommand(
			["skills", "-y"],
			runOptions(home, cwd, bin, { CLAUDECODE: "1" }),
		);
		expect(JSON.parse(stdout)[0].agents).toBe("claude-code");
		expect(JSON.parse(readFileSync(argvFile, "utf8"))[0]).toEqual(
			expect.arrayContaining(["--agent", "claude-code"]),
		);
	});

	test("-y with no project folders and no host fails", async ({
		testCliCommand,
	}) => {
		const { home, cwd, bin } = scratch({ projectCursor: false });
		const { stderr } = await testCliCommand(["skills", "-y"], {
			...runOptions(home, cwd, bin),
			code: 1,
		});
		expect(stderr).toMatch(/No coding agents detected in this project/);
		expect(stderr).toMatch(/--agent <name>/);
		expect(stderr).toMatch(/omit -y in a terminal/);
	});

	test("--skill without -y installs into the host CLI agent when the project has no folders", async ({
		testCliCommand,
	}) => {
		const { home, cwd, bin, argvFile } = scratch({
			projectCursor: false,
		});
		const { stdout } = await testCliCommand(
			["skills", "-s", "neon-realtime"],
			runOptions(home, cwd, bin, { OPENCODE: "1" }),
		);
		expect(JSON.parse(stdout)).toEqual([
			{
				scope: "this directory",
				skills: "neon-realtime",
				agents: "opencode",
				status: "installed",
			},
		]);
		expect(JSON.parse(readFileSync(argvFile, "utf8"))[0]).toEqual(
			expect.arrayContaining(["--agent", "opencode"]),
		);
	});

	test("--skill without -y, project folders, or host fails", async ({
		testCliCommand,
	}) => {
		const { home, cwd, bin, argvFile } = scratch({
			projectCursor: false,
		});
		const { stderr } = await testCliCommand(["skills", "-s", "neon"], {
			...runOptions(home, cwd, bin),
			code: 1,
		});
		expect(stderr).toMatch(
			/No coding agents detected in this project\. Pass --agent <name>, run this command from a supported agent, or run it in a terminal to pick one\./,
		);
		expect(() => readFileSync(argvFile, "utf8")).toThrow();
	});

	test("does not spawn without -y", async ({ testCliCommand }) => {
		const { home, cwd, bin, argvFile } = scratch();
		const { stderr } = await testCliCommand(["skills"], {
			...runOptions(home, cwd, bin),
			code: 1,
		});
		expect(stderr).toMatch(/Pass -y to install the default skills/);
		expect(() => readFileSync(argvFile, "utf8")).toThrow();
	});

	test("skill alias installs default skills into detected project agents", async ({
		testCliCommand,
	}) => {
		const { home, cwd, bin, argvFile } = scratch();
		const { stdout, stderr } = await testCliCommand(
			["skill", "-y"],
			runOptions(home, cwd, bin, { NEON_API_KEY: "" }),
		);
		expect(stderr).not.toMatch(/Cannot run interactive auth/);
		expect(stderr).not.toMatch(/Authentication required/);
		expect(JSON.parse(stdout)[0]).toMatchObject({
			agents: "cursor",
			status: "installed",
		});
		expect(JSON.parse(readFileSync(argvFile, "utf8"))[0]).toEqual(
			expect.arrayContaining(["--agent", "cursor"]),
		);
	});

	test("skill alias does not spawn without -y", async ({
		testCliCommand,
	}) => {
		const { home, cwd, bin, argvFile } = scratch();
		const { stderr } = await testCliCommand(["skill"], {
			...runOptions(home, cwd, bin, { NEON_API_KEY: "" }),
			code: 1,
		});
		expect(stderr).toMatch(/Pass -y to install the default skills/);
		expect(() => readFileSync(argvFile, "utf8")).toThrow();
	});

	test("installs named skills and routes platforms to its repo", async ({
		testCliCommand,
	}) => {
		const { home, cwd, bin, argvFile } = scratch();
		const { stdout } = await testCliCommand(
			["skills", "-s", "neon", "-s", "neon-postgres-agent-platforms"],
			runOptions(home, cwd, bin),
		);
		expect(JSON.parse(stdout)).toEqual([
			{
				scope: "this directory",
				skills: "neon",
				agents: "cursor",
				status: "installed",
			},
			{
				scope: "this directory",
				skills: "neon-postgres-agent-platforms",
				agents: "cursor",
				status: "installed",
			},
		]);
		expect(JSON.parse(readFileSync(argvFile, "utf8"))).toEqual([
			[
				"-y",
				BEFORE,
				"skills@latest",
				"add",
				"neondatabase/agent-skills",
				"--skill",
				"neon",
				"--agent",
				"cursor",
				"-y",
				"--metadata",
				JSON.stringify({
					origin: "neon-cli",
					command: "skills",
					version: pkg.version,
				}),
			],
			[
				"-y",
				BEFORE,
				"skills@latest",
				"add",
				"neondatabase/neon-for-agent-platforms",
				"--skill",
				"neon-postgres-agent-platforms",
				"--agent",
				"cursor",
				"-y",
				"--metadata",
				JSON.stringify({
					origin: "neon-cli",
					command: "skills",
					version: pkg.version,
				}),
			],
		]);
		expect(npmCalls(bin)).toEqual([NPM_CONFIG]);
	});

	test("holds the skills CLI and its dependencies to releases at least 7 days old", async ({
		testCliCommand,
	}) => {
		const { home, cwd, bin, argvFile } = scratch();
		const ranAt = Date.now();
		await testCliCommand(["skills", "-y"], runOptions(home, cwd, bin));
		const [argv] = JSON.parse(readFileSync(argvFile, "utf8"));
		expect(argv.slice(0, 4)).toEqual([
			"-y",
			BEFORE,
			"skills@latest",
			"add",
		]);
		expect(daysBefore(argv[1], ranAt)).toBeGreaterThan(7 - 1 / 24);
		expect(daysBefore(argv[1], ranAt)).toBeLessThanOrEqual(7);
	});

	test("keeps a longer min-release-age from npm config", async ({
		testCliCommand,
	}) => {
		const { home, cwd, bin, argvFile } = scratch();
		const ranAt = Date.now();
		await testCliCommand(
			["skills", "update", "-y"],
			runOptions(home, cwd, bin, {
				SKILLS_NPM_CONFIG:
					"npm-version=10.9.4\noffline=false\nbefore=null\nmin-release-age=14\n",
			}),
		);
		const [argv] = JSON.parse(readFileSync(argvFile, "utf8"));
		expect(argv).toEqual([
			"-y",
			BEFORE,
			"skills@latest",
			"update",
			"-p",
			"-y",
		]);
		expect(daysBefore(argv[1], ranAt)).toBeGreaterThan(14 - 1 / 24);
		expect(daysBefore(argv[1], ranAt)).toBeLessThanOrEqual(14);
	});

	test("passes --min-release-age=7 on npm 11.13 unless npm sets a stricter release age", async ({
		testCliCommand,
	}) => {
		const { home, cwd, bin, argvFile } = scratch();
		await testCliCommand(
			["skills", "-y"],
			runOptions(home, cwd, bin, {
				SKILLS_NPM_CONFIG:
					"npm-version=11.13.0\noffline=false\nbefore=null\nmin-release-age=null\n",
			}),
		);
		await testCliCommand(
			["skills", "update", "-y"],
			runOptions(home, cwd, bin, {
				SKILLS_NPM_CONFIG: `npm-version=11.13.0\noffline=false\nbefore=${new Date(Date.now() - 14 * DAY_MS).toString()}\nmin-release-age=null\n`,
			}),
		);
		const [install, update] = JSON.parse(readFileSync(argvFile, "utf8"));
		expect(install.slice(0, 4)).toEqual([
			"-y",
			"--min-release-age=7",
			"skills@latest",
			"add",
		]);
		expect(update).toEqual(["-y", "skills@latest", "update", "-p", "-y"]);
	});

	test("runs skills@latest without --before when npm is offline", async ({
		testCliCommand,
	}) => {
		const { home, cwd, bin, argvFile } = scratch();
		await testCliCommand(
			["skills", "-y"],
			runOptions(home, cwd, bin, {
				SKILLS_NPM_CONFIG:
					"npm-version=10.9.4\noffline=true\nbefore=null\nmin-release-age=null\n",
			}),
		);
		expect(
			JSON.parse(readFileSync(argvFile, "utf8"))[0].slice(0, 3),
		).toEqual(["-y", "skills@latest", "add"]);
	});

	test("a failed npm config lookup fails the install before npx runs", async ({
		testCliCommand,
	}) => {
		const { home, cwd, bin, argvFile } = scratch();
		const { stdout, stderr } = await testCliCommand(
			["skills", "-s", "neon", "-s", "neon-postgres-agent-platforms"],
			{
				...runOptions(home, cwd, bin, {
					SKILLS_NPM_EXIT: "1",
					SKILLS_NPM_STDERR: "npm error code EACCES",
				}),
				code: 1,
			},
		);
		expect(
			JSON.parse(stdout).map((row: { error: string }) => row.error),
		).toEqual(["npm config lookup failed", "npm config lookup failed"]);
		expect(stderr).toMatch(/npm error code EACCES/);
		expect(stderr).toMatch(
			/Could not read npm's release settings with `npm config get npm-version offline before min-release-age`\./,
		);
		expect(stderr).toMatch(
			/Retry with: neon skills -s neon -s neon-postgres-agent-platforms --agent cursor -y/,
		);
		expect(npmCalls(bin)).toEqual([NPM_CONFIG]);
		expect(() => readFileSync(argvFile, "utf8")).toThrow();
	});

	test("a failed npm config lookup fails update before npx runs", async ({
		testCliCommand,
	}) => {
		const { home, cwd, bin, argvFile } = scratch();
		const { stdout, stderr } = await testCliCommand(
			["skills", "update", "-y"],
			{
				...runOptions(home, cwd, bin, {
					SKILLS_NPM_EXIT: "1",
					SKILLS_NPM_STDERR: "npm error code EACCES",
				}),
				code: 1,
			},
		);
		expect(JSON.parse(stdout)).toEqual([
			{
				scope: "this directory",
				status: "failed",
				error: "npm config lookup failed",
			},
		]);
		expect(stderr).toMatch(/npm error code EACCES/);
		expect(stderr).toMatch(/Retry with: neon skills update -y/);
		expect(() => readFileSync(argvFile, "utf8")).toThrow();
	});

	test("adds the universal target for skills already in .agents/skills", async ({
		testCliCommand,
	}) => {
		const { home, cwd, bin, argvFile } = scratch({ projectCursor: false });
		mkdirSync(join(cwd, ".agents", "skills", "neon"), { recursive: true });
		writeFileSync(join(cwd, ".agents", "skills", "neon", "SKILL.md"), "");
		const { stdout } = await testCliCommand(
			[
				"skills",
				"-s",
				"neon",
				"-s",
				"neon-postgres",
				"--agent",
				"claude-code",
			],
			runOptions(home, cwd, bin),
		);
		expect(JSON.parse(stdout)).toEqual([
			{
				scope: "this directory",
				skills: "neon-postgres",
				agents: "claude-code",
				status: "installed",
			},
			{
				scope: "this directory",
				skills: "neon",
				agents: "claude-code",
				status: "installed",
			},
		]);
		const metadata = JSON.stringify({
			origin: "neon-cli",
			command: "skills",
			version: pkg.version,
		});
		expect(JSON.parse(readFileSync(argvFile, "utf8"))).toEqual([
			[
				"-y",
				BEFORE,
				"skills@latest",
				"add",
				"neondatabase/agent-skills",
				"--skill",
				"neon-postgres",
				"--agent",
				"claude-code",
				"-y",
				"--metadata",
				metadata,
			],
			[
				"-y",
				BEFORE,
				"skills@latest",
				"add",
				"neondatabase/agent-skills",
				"--skill",
				"neon",
				"--agent",
				"claude-code",
				"--agent",
				"universal",
				"-y",
				"--metadata",
				metadata,
			],
		]);
		expect(npmCalls(bin)).toEqual([NPM_CONFIG]);
	});

	test("rejects unknown skills and --skill *", async ({ testCliCommand }) => {
		const { home, cwd, bin } = scratch();
		const { stderr: unknownSkill } = await testCliCommand(
			["skills", "-y", "-s", "eve"],
			{ ...runOptions(home, cwd, bin), code: 1 },
		);
		expect(unknownSkill).toMatch(/Unknown skill: <redacted invalid value>/);
		const { stderr: star } = await testCliCommand(
			["skills", "-y", "-s", "*"],
			{ ...runOptions(home, cwd, bin), code: 1 },
		);
		expect(star).toMatch(/does not accept --skill \*/);
	});

	test("skips auth and context enrichment", async ({ testCliCommand }) => {
		const { home, cwd, bin } = scratch();
		writeFileSync(
			join(cwd, ".neon"),
			JSON.stringify({ projectId: "proj-from-neon" }),
		);
		const { stdout, stderr } = await testCliCommand(
			["skills", "-y"],
			runOptions(home, cwd, bin),
		);
		expect(stderr).not.toMatch(/Cannot run interactive auth/);
		expect(stderr).not.toMatch(/Authentication required/);
		expect(JSON.parse(stdout)[0].status).toBe("installed");
	});

	test("update routes to npx skills update -p", async ({
		testCliCommand,
	}) => {
		const { home, cwd, bin, argvFile } = scratch();
		const { stdout } = await testCliCommand(
			["skills", "update", "-y"],
			runOptions(home, cwd, bin),
		);
		expect(JSON.parse(stdout)).toEqual([
			{ scope: "this directory", status: "updated" },
		]);
		expect(JSON.parse(readFileSync(argvFile, "utf8"))).toEqual([
			["-y", BEFORE, "skills@latest", "update", "-p", "-y"],
		]);
	});

	test("skill update alias routes to npx skills update -p", async ({
		testCliCommand,
	}) => {
		const { home, cwd, bin, argvFile } = scratch();
		const { stdout, stderr } = await testCliCommand(
			["skill", "update", "-y"],
			runOptions(home, cwd, bin, { NEON_API_KEY: "" }),
		);
		expect(stderr).not.toMatch(/Cannot run interactive auth/);
		expect(stderr).not.toMatch(/Authentication required/);
		expect(JSON.parse(stdout)).toEqual([
			{ scope: "this directory", status: "updated" },
		]);
		expect(JSON.parse(readFileSync(argvFile, "utf8"))).toEqual([
			["-y", BEFORE, "skills@latest", "update", "-p", "-y"],
		]);
	});

	test("update reports none when the child has nothing to update", async ({
		testCliCommand,
	}) => {
		const { home, cwd, bin } = scratch();
		const { stdout } = await testCliCommand(
			["skills", "update", "-y"],
			runOptions(home, cwd, bin, {
				SKILLS_CHILD_STDOUT:
					"\u001b[38;5;145mChecking for skill updates…\u001b[0m\nNo project skills to update.\n",
			}),
		);
		expect(JSON.parse(stdout)).toEqual([
			{
				scope: "this directory",
				status: "none",
				detail: "No project skills to update.",
			},
		]);
	});

	test("update detail is the result line after progress", async ({
		testCliCommand,
	}) => {
		const { home, cwd, bin } = scratch();
		const { stdout } = await testCliCommand(
			["skills", "update", "-y"],
			runOptions(home, cwd, bin, {
				SKILLS_CHILD_STDOUT:
					"Checking for skill updates…\nUpdating for: Universal\nRefreshing 1 skill(s)…\n✓ Updated 1 skill(s)\n",
			}),
		);
		expect(JSON.parse(stdout)).toEqual([
			{
				scope: "this directory",
				status: "updated",
				detail: "✓ Updated 1 skill(s)",
			},
		]);
	});

	test("update --global none reads the lock-file no-op", async ({
		testCliCommand,
	}) => {
		const { home, cwd, bin } = scratch();
		const { stdout } = await testCliCommand(
			["skills", "update", "--global", "-y"],
			runOptions(home, cwd, bin, {
				SKILLS_CHILD_STDOUT:
					"Checking for skill updates…\nNo global skills tracked in lock file.\n",
			}),
		);
		expect(JSON.parse(stdout)).toEqual([
			{
				scope: "user-level",
				status: "none",
				detail: "No global skills tracked in lock file.",
			},
		]);
	});

	test("update --global uses -g", async ({ testCliCommand }) => {
		const { home, cwd, bin, argvFile } = scratch();
		await testCliCommand(
			["skills", "update", "--global", "-y"],
			runOptions(home, cwd, bin),
		);
		expect(JSON.parse(readFileSync(argvFile, "utf8"))).toEqual([
			["-y", BEFORE, "skills@latest", "update", "-g", "-y"],
		]);
	});

	test("update rejects --skill before spawn", async ({ testCliCommand }) => {
		const { home, cwd, bin, argvFile } = scratch();
		const { stderr } = await testCliCommand(
			["skills", "update", "-y", "--skill", "neon"],
			{ ...runOptions(home, cwd, bin), code: 1 },
		);
		expect(stderr).toMatch(/does not take --skill/);
		expect(() => readFileSync(argvFile, "utf8")).toThrow();
	});

	test("update help does not advertise --agent", async ({
		testCliCommand,
	}) => {
		const { home, cwd, bin } = scratch();
		const { stdout, stderr } = await testCliCommand(
			["skills", "update", "--help"],
			runOptions(home, cwd, bin),
		);
		const text = `${stdout}\n${stderr}`;
		const flat = strip(text).replace(/\s+/g, " ");
		expect(text).toMatch(/skills update/);
		expect(text).not.toMatch(/--agent/);
		expect(text).not.toMatch(/--skill/);
		expect(text).not.toMatch(/-y, -y/);
		expect(flat).toContain("Skip the confirm prompt");
		expect(flat).not.toContain("Detected agents");
	});

	test("update without -y fails before spawn", async ({ testCliCommand }) => {
		const { home, cwd, bin, argvFile } = scratch();
		const { stderr } = await testCliCommand(["skills", "update"], {
			...runOptions(home, cwd, bin),
			code: 1,
		});
		expect(stderr).toMatch(/Pass -y to update installed skills/);
		expect(() => readFileSync(argvFile, "utf8")).toThrow();
	});

	test("install --global passes -g and names user-level scope", async ({
		testCliCommand,
	}) => {
		const { home, cwd, bin, argvFile } = scratch();
		mkdirSync(join(home, ".cursor"));
		const { stdout } = await testCliCommand(
			["skills", "-y", "--global"],
			runOptions(home, cwd, bin),
		);
		expect(JSON.parse(readFileSync(argvFile, "utf8"))[0]).toContain("-g");
		expect(JSON.parse(stdout)[0].scope).toBe("user-level");
		expect(JSON.parse(stdout)[0]).not.toHaveProperty("source");
	});

	test("failed install keeps the child dump out of the table", async ({
		testCliCommand,
	}) => {
		const { home, cwd, bin } = scratch();
		const dump =
			"npm error code ENOENT npm error syscall spawn sh npm error path /tmp/x";
		const { stdout, stderr } = await testCliCommand(["skills", "-y"], {
			...runOptions(home, cwd, bin, {
				SKILLS_CHILD_EXIT: "1",
				SKILLS_CHILD_STDERR: dump,
			}),
			code: 1,
		});
		const row = JSON.parse(stdout)[0];
		expect(row.status).toBe("failed");
		expect(row.error).toBe("skills CLI failed");
		expect(row.error).not.toContain("syscall");
		expect(stderr).toMatch(/Retry with: neon skills -s neon/);
		expect(stderr).toMatch(/--agent cursor -y/);
		expect(stderr).not.toMatch(/neondatabase\/agent-skills/);
		expect(stderr.match(/Retry with:/g)?.length).toBe(1);
		expect(stderr).not.toMatch(/Command failed with exit code/);
		expect(stderr.match(/syscall spawn sh/g)?.length).toBe(1);
	});

	test("failed update retries the neon command", async ({
		testCliCommand,
	}) => {
		const { home, cwd, bin } = scratch();
		const { stderr } = await testCliCommand(["skills", "update", "-y"], {
			...runOptions(home, cwd, bin, {
				SKILLS_CHILD_EXIT: "1",
				SKILLS_CHILD_STDERR: "boom",
			}),
			code: 1,
		});
		expect(stderr).toMatch(/Retry with: neon skills update -y/);
		expect(stderr).not.toMatch(/npx /);
	});

	test("failed update --global retries with --global", async ({
		testCliCommand,
	}) => {
		const { home, cwd, bin } = scratch();
		const { stderr } = await testCliCommand(
			["skills", "update", "--global", "-y"],
			{
				...runOptions(home, cwd, bin, {
					SKILLS_CHILD_EXIT: "1",
					SKILLS_CHILD_STDERR: "boom",
				}),
				code: 1,
			},
		);
		expect(stderr).toMatch(/Retry with: neon skills update --global -y/);
		expect(stderr).not.toMatch(/npx /);
	});

	test("failed multi-source retry names every failed skill", async ({
		testCliCommand,
	}) => {
		const { home, cwd, bin } = scratch();
		const { stderr } = await testCliCommand(
			["skills", "-s", "neon", "-s", "neon-postgres-agent-platforms"],
			{
				...runOptions(home, cwd, bin, {
					SKILLS_CHILD_EXIT: "1",
					SKILLS_CHILD_STDERR: "boom",
				}),
				code: 1,
			},
		);
		expect(stderr).toMatch(
			/Retry with: neon skills -s neon -s neon-postgres-agent-platforms --agent cursor -y/,
		);
	});

	test("failed --global retry keeps user-level scope", async ({
		testCliCommand,
	}) => {
		const { home, cwd, bin } = scratch();
		const { stderr } = await testCliCommand(
			["skills", "-y", "--global", "--agent", "cursor"],
			{
				...runOptions(home, cwd, bin, {
					SKILLS_CHILD_EXIT: "1",
					SKILLS_CHILD_STDERR: "boom",
				}),
				code: 1,
			},
		);
		expect(stderr).toMatch(/Retry with: neon skills -s neon/);
		expect(stderr).toMatch(/--agent cursor --global -y/);
	});

	describe("without git", () => {
		const cloneFailure = [
			"■  Failed to clone repository",
			"│  [SKILLS_GIT_CLONE_FAILED] Failed to clone https://github.com/neondatabase/agent-skills.git: Error: spawn git ENOENT",
			"│      at ChildProcess._handle.onexit (node:internal/child_process)",
			"└  Installation failed",
		].join("\n");
		const updateFailure = [
			"Checking skills from source: neondatabase/agent-skills",
			"Found 1 global update(s)",
			"  ✗ Failed to update neon: Failed to clone https://github.com/neondatabase/agent-skills.git: Error: spawn git ENOENT",
			"Failed to update 1 skill(s)",
		].join("\n");
		const gitSentence =
			'ERROR: Downloading Neon skills needs Git, and "git" was not found on PATH. Install Git (https://git-scm.com/downloads) or add it to PATH, then retry.';

		test("install names Git instead of the skills CLI output", async ({
			testCliCommand,
		}) => {
			const { home, cwd, bin } = scratch();
			const { stderr } = await testCliCommand(
				["skills", "-y", "--global", "--agent", "opencode"],
				{
					...runOptions(home, cwd, bin, {
						SKILLS_CHILD_EXIT: "1",
						SKILLS_CHILD_STDOUT: cloneFailure,
					}),
					code: 1,
				},
			);
			expect(stderr).toContain(gitSentence);
			expect(stderr).toMatch(
				/Retry with: neon skills -s neon .*--agent opencode --global -y/,
			);
			expect(stderr).not.toMatch(/ENOENT|node:internal|SKILLS_GIT/);
		});

		test("update names Git instead of the skills CLI output", async ({
			testCliCommand,
		}) => {
			const { home, cwd, bin } = scratch();
			const { stderr } = await testCliCommand(
				["skills", "update", "--global", "-y"],
				{
					...runOptions(home, cwd, bin, {
						SKILLS_CHILD_EXIT: "1",
						SKILLS_CHILD_STDOUT: updateFailure,
					}),
					code: 1,
				},
			);
			expect(stderr).toContain(gitSentence);
			expect(stderr).toMatch(
				/Retry with: neon skills update --global -y/,
			);
			expect(stderr).not.toMatch(/ENOENT|node:internal|SKILLS_GIT/);
		});
	});

	test("names a missing npx", async ({ testCliCommand }) => {
		const { home, cwd } = scratch();
		const empty = mkdtempSync(join(tmpdir(), "neon-skills-empty-"));
		dirs.push(empty);
		const { stderr } = await testCliCommand(["skills", "-y"], {
			...runOptions(home, cwd, empty, { PATH: empty }),
			code: 1,
		});
		expect(stderr).toMatch(/needs npx \(Node\.js\) to run the skills CLI/);
		expect(stderr).not.toMatch(/neondatabase\/agent-skills/);
	});

	test("help lists install and update", async ({ testCliCommand }) => {
		const { home, cwd, bin } = scratch();
		const { stdout, stderr } = await testCliCommand(["skills", "--help"], {
			...runOptions(home, cwd, bin),
		});
		const flat = strip(`${stdout}\n${stderr}`).replace(/\s+/g, " ");
		const compact = flat.replace(/\s+/g, "");
		expect(flat).toMatch(/-s, --skill/);
		expect(flat).toMatch(/-a, --agent/);
		expect(flat).toMatch(/skills update/);
		expect(flat).not.toMatch(/-y, -y/);
		for (const agent of skillsInstallableAgents()) {
			expect(compact).toContain(agent);
		}
		expect(compact).toContain(AGENT_SKILLS_SOURCE);
		expect(compact).toContain(PLATFORMS_SKILLS_SOURCE);
		expect(compact.split(AGENT_SKILLS_SOURCE).length - 1).toBe(1);
		for (const row of NEON_SKILL_CATALOG) {
			expect(compact).toContain(row.skill);
		}
		expect(compact).toContain("exceptneon-postgres-agent-platforms");
		expect(flat).toContain("Detected agents");
		expect(flat).toContain("skills -y -s neon -s neon-ai-gateway");
		expect(flat).toContain(
			"skills -s neon -s neon-ai-gateway --agent cursor",
		);
		expect(flat).toContain("Does not select agents");
	});

	test("installs named skills without -y when --agent is set", async ({
		testCliCommand,
	}) => {
		const { home, cwd, bin, argvFile } = scratch({ projectCursor: false });
		const { stdout } = await testCliCommand(
			["skills", "--agent", "cursor", "-s", "neon"],
			runOptions(home, cwd, bin),
		);
		expect(JSON.parse(stdout)[0].agents).toBe("cursor");
		expect(JSON.parse(stdout)[0].skills).toBe("neon");
		expect(JSON.parse(readFileSync(argvFile, "utf8"))[0]).toEqual(
			expect.arrayContaining(["--agent", "cursor", "--skill", "neon"]),
		);
	});

	test("-a is an alias for --agent", async ({ testCliCommand }) => {
		const { home, cwd, bin, argvFile } = scratch({ projectCursor: false });
		const { stdout } = await testCliCommand(
			["skills", "-y", "-a", "cursor"],
			runOptions(home, cwd, bin),
		);
		expect(JSON.parse(stdout)[0].agents).toBe("cursor");
		expect(JSON.parse(readFileSync(argvFile, "utf8"))[0]).toEqual(
			expect.arrayContaining(["--agent", "cursor"]),
		);
	});

	test("rejects unknown --agent before spawn", async ({ testCliCommand }) => {
		const { home, cwd, bin, argvFile } = scratch({ projectCursor: false });
		const { stderr } = await testCliCommand(
			["skills", "-y", "--agent", "eve"],
			{ ...runOptions(home, cwd, bin), code: 1 },
		);
		expect(stderr).toMatch(/Unknown agent: <redacted invalid value>/);
		expect(() => readFileSync(argvFile, "utf8")).toThrow();
	});

	test("update rejects --agent before spawn", async ({ testCliCommand }) => {
		const { home, cwd, bin, argvFile } = scratch();
		const { stderr } = await testCliCommand(
			["skills", "update", "-y", "--agent", "cursor"],
			{ ...runOptions(home, cwd, bin), code: 1 },
		);
		expect(stderr).toMatch(/does not take --agent/);
		expect(() => readFileSync(argvFile, "utf8")).toThrow();
	});
});
