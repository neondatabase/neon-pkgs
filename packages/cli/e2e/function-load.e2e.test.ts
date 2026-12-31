import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	createProject,
	deleteProject,
	runCli,
	uniqueProjectName,
	waitForProjectReady,
} from "./helpers.js";

const WORKS = `export default () => new Response("ok");\n`;
const BROKEN = `if (!process.env.FEED_KEY) throw new Error("FEED_KEY is not set.");\n${WORKS}`;
const REASON = "deployed bundle failed to load: FEED_KEY is not set.";

/**
 * Neon calls a Function `completed` once it is built. If it doesn't load, the status usually
 * becomes `failed` after 36 seconds, so these tests go by the reason, which is always there.
 */
describe.sequential("e2e — a deployed Function that can't load", () => {
	let projectId: string;
	let cwd: string;

	const run = (...args: string[]) =>
		runCli([...args, "--project-id", projectId, "--branch", "main"], {
			cwd,
		});
	const write = (name: string, code: string) => {
		mkdirSync(join(cwd, name), { recursive: true });
		writeFileSync(join(cwd, name, "index.ts"), code);
	};
	const deploy = () =>
		run("deploy", "-y", "--no-env-pull", "--config", join(cwd, "neon.ts"));

	beforeAll(async () => {
		projectId = await createProject({
			name: uniqueProjectName("cli-function-load"),
		});
		await waitForProjectReady(projectId);
		cwd = mkdtempSync(join(tmpdir(), "neon-function-load-e2e-"));
		writeFileSync(
			join(cwd, "neon.ts"),
			`export default { functions: {
				api: { name: "Api", source: "./api" },
				feed: { name: "Feed", source: "./feed" },
			} };\n`,
		);
		write("api", WORKS);
		write("feed", BROKEN);
	}, 180_000);

	afterAll(async () => {
		if (projectId) await deleteProject(projectId);
		if (cwd) rmSync(cwd, { recursive: true, force: true });
	});

	it("fails neon deploy with the Function and the reason", async () => {
		const result = await deploy();

		expect(result.code).toBe(1);
		expect(result.stderr).toMatch(
			/"feed" deployment 1 failed: deployed bundle failed to load: FEED_KEY is not set\./,
		);
		expect(result.stderr).not.toContain('"api" deployment');
		const output = JSON.parse(result.stdout);
		expect(output.deployments).toEqual([
			{
				slug: "feed",
				deploymentId: 1,
				kind: "failed",
				error: expect.stringContaining(REASON),
			},
		]);
		expect(
			output.applied.map((c: { identifier: string }) => c.identifier),
		).toEqual(expect.arrayContaining(["function:api", "function:feed"]));
	}, 180_000);

	it("passes once the Function loads", async () => {
		write("feed", WORKS);

		const result = await deploy();

		expect(result.stderr).not.toContain("ERROR");
		expect(result.code).toBe(0);
		expect(JSON.parse(result.stdout).warnings).toEqual([]);
	}, 180_000);

	it("fails neon functions deploy with the reason", async () => {
		write("feed", BROKEN);

		const result = await run(
			"functions",
			"deploy",
			"feed",
			"--src",
			"feed",
		);

		expect(result.code).toBe(1);
		expect(result.stderr).toContain(REASON);
		expect(JSON.parse(result.stdout)).toMatchObject({
			status: "failed",
			error: expect.stringContaining(REASON),
		});
	}, 180_000);
});
