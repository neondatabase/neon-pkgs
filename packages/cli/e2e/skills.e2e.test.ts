import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import { AGENT_SKILLS_SOURCE } from "../src/skills/catalog.js";
import { fetchSkillsTree } from "../src/skills/freshness.js";
import { npmEnvForIsolatedHome } from "../src/test_utils/npm_env.js";
import { runCli } from "./helpers.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
	while (cleanups.length > 0) cleanups.shift()?.();
});

/** A HOME, config directory, and project directory nothing else has touched. */
const machine = (extraEnv: Record<string, string> = {}) => {
	const root = mkdtempSync(join(tmpdir(), "neon-skills-e2e-"));
	cleanups.push(() => rmSync(root, { recursive: true, force: true }));
	const dirs = {
		home: join(root, "home"),
		config: join(root, "config"),
		app: join(root, "app"),
	};
	for (const dir of Object.values(dirs)) mkdirSync(dir);
	const env = {
		...npmEnvForIsolatedHome(),
		HOME: dirs.home,
		XDG_STATE_HOME: undefined,
		NO_UPDATE_NOTIFIER: undefined,
		CI: "",
		...extraEnv,
	};
	const neon = (args: string[], json = true) =>
		runCli(args, {
			apiKey: null,
			configDir: dirs.config,
			cwd: dirs.app,
			env,
			json,
		});
	return { ...dirs, neon };
};

type Row = { scope: string; skill: string; status: string };

const statusOf = async (
	neon: ReturnType<typeof machine>["neon"],
	args: string[],
): Promise<Row[]> => {
	const result = await neon(["skills", "status", ...args]);
	expect(result.code, result.stderr).toBe(0);
	return JSON.parse(result.stdout);
};

const rewriteLock = (
	path: string,
	skill: string,
	field: "computedHash" | "skillFolderHash",
) => {
	const lock = JSON.parse(readFileSync(path, "utf8"));
	lock.skills[skill][field] = "0".repeat(40);
	writeFileSync(path, JSON.stringify(lock));
};

describe("neon skills install", () => {
	for (const [launch, npmEnv] of [
		["npm exec --package", { npm_config_package: "neon@latest" }],
		["npm exec -c", { npm_config_call: "neon skills -y" }],
	] as const) {
		it(`installs when the CLI was started with ${launch}`, async () => {
			const { app, neon } = machine(npmEnv);
			const install = await neon(
				["skills", "-y", "-s", "neon", "--agent", "cursor"],
				false,
			);
			expect(install.code, install.stderr).toBe(0);
			const lock = JSON.parse(
				readFileSync(join(app, "skills-lock.json"), "utf8"),
			);
			expect(Object.keys(lock.skills)).toEqual(["neon"]);
		});
	}

	for (const scope of ["project", "global"] as const) {
		it(`updates the shared .agents/skills copy an agent links to (${scope})`, async () => {
			const { app, home, neon } = machine();
			const root = scope === "global" ? home : app;
			const scopeArgs = scope === "global" ? ["--global"] : [];
			const linked = await neon(
				[
					"skills",
					...scopeArgs,
					"-y",
					"-s",
					"neon",
					"--agent",
					"claude-code",
					"--agent",
					"cursor",
				],
				false,
			);
			expect(linked.code, linked.stderr).toBe(0);
			const shared = join(root, ".agents", "skills", "neon");
			const agentDir = join(root, ".claude", "skills", "neon");
			expect(lstatSync(agentDir).isSymbolicLink()).toBe(true);
			const skillMd = join(shared, "SKILL.md");
			const original = readFileSync(skillMd, "utf8");
			writeFileSync(skillMd, `${original}\nstale copy\n`);

			const update = await neon(
				[
					"skills",
					...scopeArgs,
					"-y",
					"-s",
					"neon",
					"--agent",
					"claude-code",
				],
				false,
			);
			expect(update.code, update.stderr).toBe(0);
			expect(lstatSync(agentDir).isSymbolicLink()).toBe(true);
			expect(realpathSync(agentDir)).toBe(realpathSync(shared));
			expect(readFileSync(skillMd, "utf8")).toBe(original);
		});
	}

	it("installs from a GitHub Copilot CLI shell, which exports core.fsmonitor to git", async () => {
		const { app, neon } = machine({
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
		const install = await neon(
			["skills", "-y", "-s", "neon", "--agent", "cursor"],
			false,
		);
		expect(install.code, install.stderr).toBe(0);
		const lock = JSON.parse(
			readFileSync(join(app, "skills-lock.json"), "utf8"),
		);
		expect(Object.keys(lock.skills)).toEqual(["neon"]);
	});
});

describe("neon skills status", () => {
	it("hashes files from the revision of the tree even after HEAD moves", async () => {
		// The first revision of skills/neon contained only SKILL.md.
		const tree = await fetchSkillsTree(
			AGENT_SKILLS_SOURCE,
			"83a68bb66a760593ab5c5b2ac5ffa576dcb9e46f",
			process.env,
		);
		const hashes = await tree.contentHashes("skills/neon");
		expect(hashes.contentV2).toBe(
			"cb3ea999536a3ee3c02e4bd403a48e21dce69a44450515e3762e72ebfaf32de2",
		);
	});

	it("matches a fresh project install, then flags it once the lock falls behind", async () => {
		const { app, neon } = machine();
		const install = await neon(
			["skills", "-y", "-s", "neon", "--agent", "cursor"],
			false,
		);
		expect(install.code, install.stderr).toBe(0);

		expect(await statusOf(neon, [])).toEqual([
			{ scope: "this directory", skill: "neon", status: "up to date" },
		]);

		rewriteLock(join(app, "skills-lock.json"), "neon", "computedHash");
		expect(await statusOf(neon, [])).toEqual([
			{ scope: "this directory", skill: "neon", status: "outdated" },
		]);
	});

	it("matches a project install checked out with core.autocrlf=true", async () => {
		const { neon } = machine({
			GIT_CONFIG_COUNT: "1",
			GIT_CONFIG_KEY_0: "core.autocrlf",
			GIT_CONFIG_VALUE_0: "true",
		});
		const install = await neon(
			["skills", "-y", "-s", "neon", "--agent", "cursor"],
			false,
		);
		expect(install.code, install.stderr).toBe(0);

		expect(await statusOf(neon, [])).toEqual([
			{ scope: "this directory", skill: "neon", status: "up to date" },
		]);
	});

	it("matches a fresh user-level install, then flags it once the lock falls behind", async () => {
		const { home, neon } = machine();
		const install = await neon(
			["skills", "--global", "-y", "-s", "neon", "--agent", "cursor"],
			false,
		);
		expect(install.code, install.stderr).toBe(0);

		expect(await statusOf(neon, ["--global"])).toEqual([
			{ scope: "user-level", skill: "neon", status: "up to date" },
		]);

		rewriteLock(
			join(home, ".agents", ".skill-lock.json"),
			"neon",
			"skillFolderHash",
		);
		expect(await statusOf(neon, ["--global"])).toEqual([
			{ scope: "user-level", skill: "neon", status: "outdated" },
		]);
	});

	it("reports an empty lock without contacting GitHub", async () => {
		const { neon } = machine();
		expect(await statusOf(neon, [])).toEqual([]);
	});
});

describe("outdated skills notice", () => {
	const KEY = "neondatabase/agent-skills:skills/neon";

	/** Waits for the background check to leave a settled result for the `neon` folder. */
	const checkedFolder = async (config: string) => {
		const cachePath = join(config, "skills-check.json");
		const folder = () =>
			existsSync(cachePath)
				? JSON.parse(readFileSync(cachePath, "utf8")).folders[KEY]
				: undefined;
		for (let i = 0; i < 60; i += 1) {
			if (folder()?.contentV2 && !folder()?.pending) break;
			await sleep(500);
		}
		return folder();
	};

	it("checks in the background, warns on the next command, and stops after an update", async () => {
		const { app, config, neon } = machine();
		const install = await neon(
			["skills", "-y", "-s", "neon", "--agent", "cursor"],
			false,
		);
		expect(install.code, install.stderr).toBe(0);
		const lockPath = join(app, "skills-lock.json");
		const installed = readFileSync(lockPath, "utf8");
		rewriteLock(lockPath, "neon", "computedHash");

		const first = await neon(["profile", "list"], false);
		expect(first.code, first.stderr).toBe(0);
		expect(first.stderr).not.toContain("Neon agent skills");
		expect(await checkedFolder(config)).toMatchObject({
			tree: expect.stringMatching(/^[0-9a-f]{40}$/),
			content: expect.stringMatching(/^[0-9a-f]{64}$/),
			contentV2: expect.stringMatching(/^[0-9a-f]{64}$/),
		});

		const second = await neon(["profile", "list"], false);
		expect(second.stderr).toContain(
			[
				"WARNING: Neon agent skills have updates:",
				"  this directory: neon",
				"Update them:",
				"  neon skills update -y",
			].join("\n"),
		);

		// An update writes the lock after the cached check.
		writeFileSync(lockPath, installed);
		rmSync(join(config, "notices.json"));
		const afterUpdate = await neon(["profile", "list"], false);
		expect(afterUpdate.stderr).not.toContain("Neon agent skills");
		await checkedFolder(config);
		const next = await neon(["profile", "list"], false);
		expect(next.stderr).not.toContain("Neon agent skills");
	});
});
