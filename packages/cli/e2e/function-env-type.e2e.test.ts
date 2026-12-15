import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { apiRequest } from "@neon/e2e-harness";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	createProject,
	deleteProject,
	runCli,
	uniqueProjectName,
} from "./helpers.js";

const FIXTURE = resolve(import.meta.dirname, "fixtures", "function-env-type");
const POLICY = join(FIXTURE, "neon.ts");

type Deployment = {
	secrets?: string[];
	config?: Record<string, string>;
};

/**
 * `type: "config"` in neon.ts against the real deploy API, which keeps secrets and config
 * variables apart and refuses to turn a secret into config in one deployment.
 */
describe.sequential("e2e — Function env type", () => {
	let projectId: string;
	let branchId: string;
	let tmp: string;

	const deploy = (tokenDeclaration: "secret" | "removed" | "config") => {
		const envFile = join(tmp, `${tokenDeclaration}.env`);
		writeFileSync(
			envFile,
			`REGION=eu\nTOKEN=t-1\nTOKEN_DECLARATION=${tokenDeclaration}\n`,
		);
		return runCli(
			[
				"deploy",
				"-y",
				"--project-id",
				projectId,
				"--branch",
				branchId,
				"--config",
				POLICY,
				"--env",
				envFile,
				"--no-env-pull",
			],
			{ cwd: FIXTURE },
		);
	};

	const activeDeployment = async (): Promise<Deployment> => {
		const result = await runCli(
			[
				"functions",
				"get",
				"gamma",
				"--project-id",
				projectId,
				"--branch",
				branchId,
			],
			{ cwd: FIXTURE },
		);
		if (result.code !== 0) throw new Error(result.stderr);
		const fn = JSON.parse(result.stdout) as {
			active_deployment?: Deployment;
		};
		return fn.active_deployment ?? {};
	};

	beforeAll(async () => {
		tmp = mkdtempSync(join(tmpdir(), "neon-function-env-type-e2e-"));
		projectId = await createProject({
			name: uniqueProjectName("cli-function-env-type"),
		});
		const { branches } = await apiRequest<{
			branches: { id: string; default?: boolean }[];
		}>(`/projects/${projectId}/branches`);
		const branch = branches.find((candidate) => candidate.default);
		if (!branch) throw new Error("project has no default branch");
		branchId = branch.id;
	}, 120_000);

	afterAll(async () => {
		if (projectId) await deleteProject(projectId);
		if (tmp) rmSync(tmp, { recursive: true, force: true });
	});

	it('deploys a type: "config" variable as config and the rest as secrets', async () => {
		const result = await deploy("secret");
		expect(result.code, result.stderr).toBe(0);
		const { applied } = JSON.parse(result.stdout) as {
			applied: {
				identifier: string;
				details?: Record<string, unknown>;
			}[];
		};
		expect(
			applied.find((change) => change.identifier === "function:gamma")
				?.details,
		).toMatchObject({ envSet: ["TOKEN"], configSet: ["REGION"] });
		const deployment = await activeDeployment();
		expect(deployment.secrets).toEqual(["TOKEN"]);
		expect(deployment.config).toEqual({ REGION: "eu" });
	}, 600_000);

	it("a secret declared as config fails with the neon.ts fix", async () => {
		const result = await deploy("config");
		expect(result.code).not.toBe(0);
		expect(result.stderr).toContain(
			'Function "gamma" declares a variable with type: "config" in neon.ts that is a secret on branch',
		);
		expect((await activeDeployment()).secrets).toEqual(["TOKEN"]);
	}, 600_000);

	it("following the fix turns the secret into config", async () => {
		const removed = await deploy("removed");
		expect(removed.code, removed.stderr).toBe(0);
		expect((await activeDeployment()).secrets ?? []).toEqual([]);

		const config = await deploy("config");
		expect(config.code, config.stderr).toBe(0);
		const deployment = await activeDeployment();
		expect(deployment.secrets ?? []).toEqual([]);
		expect(deployment.config).toEqual({ REGION: "eu", TOKEN: "t-1" });
	}, 600_000);
});
