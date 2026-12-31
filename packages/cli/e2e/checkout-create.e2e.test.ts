import {
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	createProject,
	deleteProject,
	runCli,
	runCliJson,
	uniqueProjectName,
} from "./helpers.js";

type Branch = { name: string; expires_at?: string };

/** `checkout --create` applies neon.ts to the new branch, which deploys its Functions. */
describe.sequential("e2e: neon checkout --create with variables of Functions", () => {
	let projectId: string;
	let cwd: string;

	beforeAll(async () => {
		projectId = await createProject({
			name: uniqueProjectName("cli-checkout-create"),
		});
		cwd = mkdtempSync(join(tmpdir(), "neon-checkout-create-e2e-"));
		symlinkSync(
			resolve(import.meta.dirname, "../node_modules"),
			join(cwd, "node_modules"),
		);
		writeFileSync(join(cwd, "package.json"), '{ "type": "module" }');
		writeFileSync(
			join(cwd, "api.ts"),
			'export default () => new Response("ok");',
		);
		writeFileSync(join(cwd, "empty.env"), "");
		writeFileSync(join(cwd, "part.env"), "NEON_E2E_FIRST=one\n");
		writeFileSync(
			join(cwd, "full.env"),
			"NEON_E2E_FIRST=one\nNEON_E2E_SECOND=two\n",
		);
	});

	afterAll(async () => {
		if (cwd) rmSync(cwd, { recursive: true, force: true });
		if (projectId) await deleteProject(projectId);
	});

	const writePolicy = (
		shape: "functions" | "preview" = "functions",
		newBranch = 'ttl: "1h"',
	) => {
		const functions = `functions: {
		api: {
			name: "API",
			source: "api.ts",
			env: {
				NEON_E2E_FIRST: { value: process.env.NEON_E2E_FIRST, required: true },
				NEON_E2E_SECOND: { value: process.env.NEON_E2E_SECOND, required: true },
				NEON_E2E_HOOK: { value: process.env.NEON_E2E_HOOK_LIVE ?? "none", required: true },
				NEON_E2E_RATE: { value: process.env.NEON_E2E_RATE ?? "1", required: true },
				NEON_E2E_DEFAULT: { value: process.env.NEON_E2E_DEFAULT, required: "default-branch" },
				NEON_E2E_LOG: "info",
			},
		},
	}`;
		writeFileSync(
			join(cwd, "neon.ts"),
			`import { defineConfig } from "@neon/config/v1";
export default defineConfig({
	${shape === "preview" ? `preview: { ${functions} }` : functions},
	buckets: { files: {} },
	triggers: { nightly: { type: "schedule", function: "api", cron: "0 0 * * *" } },
	branch: (branch) => (branch.exists ? {} : { ${newBranch} }),
});
`,
		);
	};

	const neon = (args: string[], env: Record<string, string> = {}) =>
		runCli([...args, "--project-id", projectId], {
			cwd,
			contextFile: join(cwd, ".neon"),
			env,
			json: false,
		});
	const branches = () =>
		runCliJson<Branch[]>(["branches", "list", "--project-id", projectId]);
	const listed = async (what: "functions" | "buckets", branch: string) =>
		runCliJson<{ slug?: string; name?: string }[]>([
			what,
			"list",
			"--project-id",
			projectId,
			"--branch",
			branch,
		]);
	const pinned = () =>
		JSON.parse(readFileSync(join(cwd, ".neon"), "utf8")).branch;

	it.each([
		["created", "functions", {}],
		["preview", "preview", {}],
		// None of these is a required variable of the new branch with a value from outside.
		[
			"others",
			"functions",
			{
				NEON_E2E_FIRST: "",
				NEON_E2E_DEFAULT: "set",
				NEON_E2E_LOG: "debug",
				NEON_E2E_OTHER: "1",
			},
		],
	] satisfies [
		string,
		"functions" | "preview",
		Record<string, string>,
	][])("creates the branch without its Functions while no variable is set (%s)", async (name, shape, env) => {
		writePolicy(shape);
		const { code, stderr } = await neon(
			["checkout", name, "--create"],
			env,
		);
		expect(code, stderr).toBe(0);
		expect(stderr).toContain(
			`WARNING: The Functions in neon.ts (api) and their triggers were not deployed to branch ${name}, because these variables are unset: NEON_E2E_FIRST, NEON_E2E_SECOND.`,
		);
		expect(pinned()).toBe(name);
		const branch = (await branches()).find((one) => one.name === name);
		expect(branch?.expires_at).toBeTruthy();
		expect(await listed("buckets", name)).toMatchObject([
			{ name: "files" },
		]);
		expect(await listed("functions", name)).toEqual([]);
	});

	it.each([
		["a variable is set", [], { NEON_E2E_FIRST: "one" }, false],
		[
			"a variable is set under another name",
			[],
			{ NEON_E2E_HOOK_LIVE: "whsec_0123456789" },
			true,
		],
		["--env is passed", ["--env", "part.env"], {}, false],
		["--env has none of them", ["--env", "empty.env"], {}, true],
		// `--env "$FILE"` in a script where FILE is unset.
		["--env is empty", ["--env", ""], {}, true],
	] satisfies [
		string,
		string[],
		Record<string, string>,
		boolean,
	][])("creates nothing when %s and another is missing", async (_, args, env, bothMissing) => {
		writePolicy();
		const before = await branches();
		const { code, stderr } = await neon(
			["checkout", "refused", "--create", ...args],
			env,
		);
		expect(code).toBe(1);
		expect(stderr).toMatch(
			/ERROR: Invalid Neon config:\n[\s\S]*"NEON_E2E_SECOND" for function "api"/,
		);
		expect(stderr.includes('"NEON_E2E_FIRST" for')).toBe(bothMissing);
		expect(await branches()).toHaveLength(before.length);
	});

	it("creates the branch without its Functions while they need a variable of it", async () => {
		writeFileSync(
			join(cwd, "neon.ts"),
			`export default {
	functions: {
		api: {
			name: "API",
			source: "api.ts",
			env: {
				NEON_E2E_FIRST: { value: process.env.NEON_E2E_FIRST, required: true },
				NEON_REALTIME_URL: { value: process.env.NEON_REALTIME_URL, required: true },
			},
		},
	},
	preview: { realtime: true },
};
`,
		);
		const { code, stderr } = await neon(
			["checkout", "provides", "--create"],
			{ NEON_E2E_FIRST: "one" },
		);
		expect(code, stderr).toBe(0);
		expect(stderr).toContain(
			"because they need NEON_REALTIME_URL, which didn't exist before the branch. To deploy them, run `neon deploy --env <file>` with the file that `neon env pull` writes.",
		);
		expect(pinned()).toBe("provides");
		expect(await listed("functions", "provides")).toEqual([]);

		const deployed = await neon(
			["deploy", "--branch", "provides", "--env", ".env.local"],
			{ NEON_E2E_FIRST: "one" },
		);
		expect(deployed.code, deployed.stderr).toBe(0);
		expect(await listed("functions", "provides")).toMatchObject([
			{ slug: "api" },
		]);
	});

	it("deploys the Functions when every variable is set, and a branch of it keeps them", async () => {
		writePolicy("functions", "protected: false");
		const deployed = await neon([
			"checkout",
			"deployed",
			"--create",
			"--env",
			"full.env",
		]);
		expect(deployed.code, deployed.stderr).toBe(0);
		expect(deployed.stderr).not.toContain("WARNING");
		expect(await listed("functions", "deployed")).toMatchObject([
			{ slug: "api" },
		]);

		writePolicy("functions", 'parent: "deployed"');
		const child = await neon(["checkout", "child", "--create"]);
		expect(child.code, child.stderr).toBe(0);
		expect(child.stderr).toContain("keep running");
		expect(await listed("functions", "child")).toMatchObject([
			{ slug: "api" },
		]);
	});

	it("still stops a deploy", async () => {
		writePolicy();
		const { code, stderr } = await neon([
			"deploy",
			"-y",
			"--branch",
			"created",
		]);
		expect(code).toBe(1);
		expect(stderr).toContain('"NEON_E2E_FIRST" for function "api"');
		expect(await listed("functions", "created")).toEqual([]);
	});
});
