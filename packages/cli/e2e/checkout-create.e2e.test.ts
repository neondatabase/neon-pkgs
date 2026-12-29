import {
	existsSync,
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

const DECLARED = (name: string) =>
	`${name}: { value: process.env.${name}, required: true }`;
const LITERAL = (name: string) => `${name}: process.env.${name}!`;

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

	const writePolicy = (variable: (name: string) => string) =>
		writeFileSync(
			join(cwd, "neon.ts"),
			`import { defineConfig } from "@neon/config/v1";
export default defineConfig({
	functions: {
		api: {
			name: "API",
			source: "api.ts",
			env: { ${variable("NEON_E2E_FIRST")}, ${variable("NEON_E2E_SECOND")}, LOG: "info" },
		},
	},
	buckets: { files: {} },
	triggers: { nightly: { type: "schedule", function: "api", cron: "0 0 * * *" } },
	branch: (branch) => (branch.exists ? {} : { ttl: "1h" }),
	experimental: { hooks: { create: { before: "echo before > hook.txt" } } },
});
`,
		);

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
		["declared", DECLARED],
		["literal", LITERAL],
	])("creates the branch without its Functions while no variable is set (%s)", async (name, variable) => {
		writePolicy(variable);
		rmSync(join(cwd, "hook.txt"), { force: true });
		const { code, stderr } = await neon(["checkout", name, "--create"]);
		expect(code, stderr).toBe(0);
		expect(stderr).toContain(
			`WARNING: Branch ${name} was created without a deploy of the Functions in neon.ts (api), because these variables are unset: NEON_E2E_FIRST, NEON_E2E_SECOND.`,
		);
		expect(pinned()).toBe(name);
		expect(existsSync(join(cwd, "hook.txt"))).toBe(true);
		const branch = (await branches()).find((one) => one.name === name);
		expect(branch?.expires_at).toBeTruthy();
		expect(await listed("buckets", name)).toMatchObject([
			{ name: "files" },
		]);
		expect(await listed("functions", name)).toEqual([]);
	});

	it.each([
		["a variable is set", [], { NEON_E2E_FIRST: "one" }],
		["--env is passed", ["--env", "part.env"], {}],
	])("creates nothing when %s and another is missing", async (_, args, env) => {
		for (const variable of [DECLARED, LITERAL]) {
			writePolicy(variable);
			const before = await branches();
			const { code, stderr } = await neon(
				["checkout", "refused", "--create", ...args],
				env,
			);
			expect(code).toBe(1);
			expect(stderr).toMatch(
				/ERROR: Invalid Neon config:\n.*"NEON_E2E_SECOND" for function "api"/,
			);
			expect(stderr).not.toContain('"NEON_E2E_FIRST" for');
			expect(await branches()).toHaveLength(before.length);
		}
	});

	it("deploys the Functions when every variable is set", async () => {
		writePolicy(DECLARED);
		const { code, stderr } = await neon([
			"checkout",
			"deployed",
			"--create",
			"--env",
			"full.env",
		]);
		expect(code, stderr).toBe(0);
		expect(stderr).not.toContain("WARNING");
		expect(await listed("functions", "deployed")).toMatchObject([
			{ slug: "api" },
		]);
	});

	it("still stops a deploy", async () => {
		for (const variable of [DECLARED, LITERAL]) {
			writePolicy(variable);
			const { code, stderr } = await neon([
				"deploy",
				"-y",
				"--branch",
				"declared",
			]);
			expect(code).toBe(1);
			expect(stderr).toContain('"NEON_E2E_FIRST" for function "api"');
		}
		expect(await listed("functions", "declared")).toEqual([]);
	});
});
