import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	createProject,
	deleteProject,
	runCli,
	uniqueProjectName,
} from "./helpers.js";

type Result = {
	applied: { identifier: string; action: string }[];
	warnings: string[];
};

/**
 * The comparison depends on what the live API returns for a deployment: the same creation time
 * from the deploy, the name update and the list, and version 1 again for a recreated function.
 */
describe.sequential("e2e: neon deploy with unchanged functions", () => {
	let projectId: string;
	let cwd: string;
	let mine: string;
	let teammate: string;

	beforeAll(async () => {
		projectId = await createProject({
			name: uniqueProjectName("cli-deploy-unchanged"),
		});
		cwd = mkdtempSync(join(tmpdir(), "neon-deploy-unchanged-e2e-"));
		mine = mkdtempSync(join(tmpdir(), "neon-e2e-config-mine-"));
		teammate = mkdtempSync(join(tmpdir(), "neon-e2e-config-teammate-"));
		symlinkSync(
			resolve(import.meta.dirname, "../node_modules"),
			join(cwd, "node_modules"),
		);
		writeFileSync(join(cwd, "package.json"), '{ "type": "module" }');
		writeFileSync(
			join(cwd, "api.ts"),
			'import message from "./message"; export default () => new Response(message);',
		);
		writeMessage("mine");
		writePolicy('api: { name: "API", source: "./api.ts" }');
	});

	afterAll(async () => {
		for (const dir of [cwd, mine, teammate]) {
			if (dir) rmSync(dir, { recursive: true, force: true });
		}
		if (projectId) await deleteProject(projectId);
	});

	const writeMessage = (message: string) =>
		writeFileSync(join(cwd, "message.ts"), `export default "${message}";`);
	const writePolicy = (functions: string) =>
		writeFileSync(
			join(cwd, "neon.ts"),
			`import { defineConfig } from "@neon/config/v1";
export default defineConfig({ functions: { ${functions} } });
`,
		);
	const neon = async (args: string[], configDir = mine) => {
		const result = await runCli(
			[...args, "--project-id", projectId, "--branch", "main"],
			{ cwd, configDir, contextFile: join(cwd, ".neon") },
		);
		expect(result.code, result.stderr).toBe(0);
		return result.stdout;
	};
	const deploy = async (configDir?: string): Promise<Result> =>
		JSON.parse(await neon(["deploy", "--no-env-pull"], configDir));
	const plan = async (): Promise<Result> =>
		JSON.parse(await neon(["config", "plan"]));
	const api = (action: string) =>
		expect.objectContaining({ identifier: "function:api", action });

	it("skips the upload until an imported file changes", async () => {
		expect((await deploy()).applied).toContainEqual(api("create"));
		expect((await plan()).applied).toContainEqual(api("noop"));
		expect((await deploy()).applied).toContainEqual(api("noop"));

		writeMessage("edited");
		expect((await plan()).applied).toContainEqual(api("update"));
		expect((await deploy()).applied).toContainEqual(api("update"));
		expect((await plan()).applied).toContainEqual(api("noop"));
	});

	it("uploads again after someone else deleted and redeployed the function", async () => {
		await neon(["functions", "delete", "api"]);
		writeMessage("mine");
		expect((await deploy()).applied).toContainEqual(api("create"));

		// Both deployments are version 1 of "api", so only their creation times differ.
		await neon(["functions", "delete", "api"]);
		writeMessage("teammate");
		expect((await deploy(teammate)).applied).toContainEqual(api("create"));

		writeMessage("mine");
		expect((await plan()).applied).toContainEqual(api("update"));
		expect((await deploy()).applied).toContainEqual(api("update"));
		expect((await plan()).applied).toContainEqual(api("noop"));
	});

	it("names a function that was removed from neon.ts", async () => {
		writePolicy("");
		for (const { warnings } of [await plan(), await deploy()]) {
			expect(warnings).toEqual([
				expect.stringContaining("neon functions delete api "),
			]);
		}
	});
});
