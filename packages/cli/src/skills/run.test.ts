import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";

import pkg from "../pkg.js";
import {
	assertSkillsNode,
	neonSkillsRetryCommand,
	nodeMeetsMinimum,
	npxCommand,
	SKILLS_MIN_NODE,
	SkillsLookupError,
	skillsAddArgs,
	skillsChildEnv,
	skillsMetadata,
	skillsReleaseAgeFlag,
	skillsUpdateArgs,
	skillsUpdateDetail,
	skillsUpdateHadNothing,
} from "./run.js";

describe("npxCommand", () => {
	test("quotes metadata JSON", () => {
		expect(
			npxCommand([
				"-y",
				"skills",
				"add",
				"--metadata",
				'{"origin":"neon-cli"}',
			]),
		).toBe(`npx -y skills add --metadata '{"origin":"neon-cli"}'`);
	});

	test("quotes * so a pasted retry does not glob", () => {
		expect(npxCommand(["-y", "skills", "add", "--skill", "*"])).toBe(
			"npx -y skills add --skill '*'",
		);
	});
});

describe("skillsMetadata", () => {
	test("tags the neon CLI as the origin", () => {
		expect(JSON.parse(skillsMetadata("skills"))).toEqual({
			origin: "neon-cli",
			command: "skills",
			version: pkg.version,
		});
	});
});

describe("skillsChildEnv", () => {
	test("drops telemetry blockers and keeps the rest", () => {
		const env = skillsChildEnv({
			PATH: "/usr/bin",
			HOME: "/tmp/home",
			DISABLE_TELEMETRY: "1",
			DO_NOT_TRACK: "1",
			NEON_API_KEY: "secret",
			NeOn_ApI_KeY: "also-secret",
			CI: "true",
		});
		expect(env.PATH).toBe("/usr/bin");
		expect(env.HOME).toBe("/tmp/home");
		expect(env.CI).toBe("true");
		expect(env).not.toHaveProperty("DISABLE_TELEMETRY");
		expect(env).not.toHaveProperty("DO_NOT_TRACK");
		expect(env).not.toHaveProperty("NEON_API_KEY");
		expect(env).not.toHaveProperty("NeOn_ApI_KeY");
	});

	test("drops the package and command a parent npm exec exported, keeps other npm config", () => {
		const env = skillsChildEnv({
			npm_config_package: "neon@latest",
			NPM_CONFIG_CALL: "neon init",
			npm_config_registry: "https://registry.example.test/",
			npm_config_userconfig: "/tmp/home/.npmrc",
		});
		expect(env).toEqual({
			npm_config_registry: "https://registry.example.test/",
			npm_config_userconfig: "/tmp/home/.npmrc",
		});
	});

	test("drops the core.fsmonitor that GitHub Copilot CLI exports, keeps its other git config", () => {
		const env = skillsChildEnv({
			GIT_CONFIG_COUNT: "4",
			GIT_CONFIG_KEY_0: "core.quotePath",
			GIT_CONFIG_VALUE_0: "false",
			GIT_CONFIG_KEY_1: "safe.bareRepository",
			GIT_CONFIG_VALUE_1: "explicit",
			GIT_CONFIG_KEY_2: "credential.interactive",
			GIT_CONFIG_VALUE_2: "false",
			GIT_CONFIG_KEY_3: "core.fsmonitor",
			GIT_CONFIG_VALUE_3: "false",
		});
		expect(env).toEqual({
			GIT_CONFIG_COUNT: "3",
			GIT_CONFIG_KEY_0: "core.quotePath",
			GIT_CONFIG_VALUE_0: "false",
			GIT_CONFIG_KEY_1: "safe.bareRepository",
			GIT_CONFIG_VALUE_1: "explicit",
			GIT_CONFIG_KEY_2: "credential.interactive",
			GIT_CONFIG_VALUE_2: "false",
		});
	});

	test("moves the git config after a dropped core.fsmonitor key down in order", () => {
		const env = skillsChildEnv({
			GIT_CONFIG_COUNT: "4",
			GIT_CONFIG_KEY_0: "Core.FsMonitor",
			GIT_CONFIG_VALUE_0: "true",
			GIT_CONFIG_KEY_1: "core.autocrlf",
			GIT_CONFIG_VALUE_1: "true",
			GIT_CONFIG_KEY_2: "core.fsmonitorHookVersion",
			GIT_CONFIG_VALUE_2: "2",
			GIT_CONFIG_KEY_3: "http.sslVerify",
			GIT_CONFIG_VALUE_3: "true",
		});
		expect(env).toEqual({
			GIT_CONFIG_COUNT: "2",
			GIT_CONFIG_KEY_0: "core.autocrlf",
			GIT_CONFIG_VALUE_0: "true",
			GIT_CONFIG_KEY_1: "http.sslVerify",
			GIT_CONFIG_VALUE_1: "true",
		});
	});

	test("sets the git config count to 0 when core.fsmonitor was the only entry", () => {
		expect(
			skillsChildEnv({
				PATH: "/usr/bin",
				GIT_CONFIG_COUNT: "1",
				GIT_CONFIG_KEY_0: "core.fsmonitor",
				GIT_CONFIG_VALUE_0: "false",
			}),
		).toEqual({ PATH: "/usr/bin", GIT_CONFIG_COUNT: "0" });
	});

	test("leaves git config without core.fsmonitor unchanged", () => {
		const autocrlf = {
			GIT_CONFIG_COUNT: "1",
			GIT_CONFIG_KEY_0: "core.autocrlf",
			GIT_CONFIG_VALUE_0: "true",
		};
		expect(skillsChildEnv(autocrlf)).toEqual(autocrlf);
	});
});

describe("assertSkillsNode", () => {
	test("accepts the skills CLI floor and refuses older Node", () => {
		expect(nodeMeetsMinimum("22.20.0", SKILLS_MIN_NODE)).toBe(true);
		expect(nodeMeetsMinimum("v24.18.0", SKILLS_MIN_NODE)).toBe(true);
		expect(nodeMeetsMinimum("20.19.0", SKILLS_MIN_NODE)).toBe(false);
		expect(() => assertSkillsNode("v20.19.0")).toThrow(
			/needs Node.js 22.20.0 or newer/,
		);
	});
});

describe("skillsAddArgs", () => {
	test("adds named skills into mapped agents", () => {
		const args = skillsAddArgs({
			source: "neondatabase/agent-skills",
			skills: ["neon", "neon-ai-gateway"],
			agents: ["cursor", "claude-code"],
			global: false,
			metadata: '{"origin":"neon-cli"}',
		});
		expect(args).toEqual([
			"add",
			"neondatabase/agent-skills",
			"--skill",
			"neon",
			"--skill",
			"neon-ai-gateway",
			"--agent",
			"cursor",
			"--agent",
			"claude-code",
			"-y",
			"--metadata",
			'{"origin":"neon-cli"}',
		]);
		expect(args.join(" ")).not.toMatch(/--skill \*/);
		expect(args.join(" ")).not.toMatch(/--agent \*/);
	});

	test("passes -g for user-level installs", () => {
		expect(
			skillsAddArgs({
				source: "neondatabase/agent-skills",
				skills: ["neon"],
				agents: ["cursor"],
				global: true,
				metadata: "{}",
			}),
		).toContain("-g");
	});

	test("rejects an empty skill list", () => {
		expect(() =>
			skillsAddArgs({
				source: "neondatabase/agent-skills",
				skills: [],
				agents: ["cursor"],
				global: false,
				metadata: "{}",
			}),
		).toThrow(/at least one --skill/);
	});
});

describe("neonSkillsRetryCommand", () => {
	test("names skills, agents, and user-level scope", () => {
		expect(
			neonSkillsRetryCommand({
				skills: ["neon", "neon-ai-gateway"],
				agents: ["cursor"],
				global: true,
			}),
		).toBe(
			"neon skills -s neon -s neon-ai-gateway --agent cursor --global -y",
		);
	});
});

describe("skillsUpdateHadNothing", () => {
	test("reads the skills CLI no-op lines", () => {
		expect(
			skillsUpdateHadNothing(
				"Checking for skill updates…\nNo project skills to update.",
			),
		).toBe(true);
		expect(
			skillsUpdateHadNothing(
				"Checking for skill updates…\nNo global skills tracked in lock file.",
			),
		).toBe(true);
		expect(
			skillsUpdateHadNothing("✓ All global skills are up to date"),
		).toBe(true);
		expect(
			skillsUpdateHadNothing(
				"Checking for skill updates…\n\nUpdating for: Universal\nChecking 2 skill(s)…\n\n\u001b[38;5;145m✓ All project skills are up to date\u001b[0m\n",
			),
		).toBe(true);
		expect(skillsUpdateHadNothing("✓ Updated 1 skill(s)")).toBe(false);
	});
});

describe("skillsUpdateDetail", () => {
	test("takes the result line, not the progress banner", () => {
		expect(
			skillsUpdateDetail(
				"\u001b[38;5;145mChecking for skill updates…\u001b[0m\nNo project skills to update.\n",
			),
		).toBe("No project skills to update.");
		expect(
			skillsUpdateDetail(
				"Checking for skill updates…\nNo global skills tracked in lock file.\nInstall skills with npx skills add -g\n",
			),
		).toBe("No global skills tracked in lock file.");
		expect(
			skillsUpdateDetail(
				"Checking for skill updates…\nUpdating for: Universal\nRefreshing 1 skill(s)…\nUpdating neon…\n  ✓ Updated neon\n✓ Updated 1 skill(s)\n",
			),
		).toBe("✓ Updated 1 skill(s)");
	});

	test("returns undefined when only the banner is present", () => {
		expect(skillsUpdateDetail("Checking for skill updates…\n")).toBe(
			undefined,
		);
	});
});

describe("skillsUpdateArgs", () => {
	test("defaults to project scope", () => {
		expect(skillsUpdateArgs({ global: false })).toEqual([
			"update",
			"-p",
			"-y",
		]);
	});

	test("uses -g for user-level updates", () => {
		expect(skillsUpdateArgs({ global: true })).toEqual([
			"update",
			"-g",
			"-y",
		]);
	});
});

describe("skillsReleaseAgeFlag", () => {
	test("names the missing npx when npm is not on PATH", async () => {
		const empty = mkdtempSync(join(tmpdir(), "neon-skills-no-npm-"));
		vi.stubEnv("PATH", empty);
		try {
			const lookup = skillsReleaseAgeFlag(empty);
			await expect(lookup).rejects.not.toBeInstanceOf(SkillsLookupError);
			await expect(lookup).rejects.toThrow(
				/neon skills needs npx \(Node\.js\) to run the skills CLI/,
			);
		} finally {
			vi.unstubAllEnvs();
			rmSync(empty, { recursive: true, force: true });
		}
	});
});
