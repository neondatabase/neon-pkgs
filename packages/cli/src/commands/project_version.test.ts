import {
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect } from "vitest";
import {
	test as cliTest,
	type RecordedRequest,
} from "../test_utils/fixtures.js";

const test = cliTest.extend<{ cwd: string }>({
	cwd: async ({}, use) => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-project-version-"));
		try {
			await use(cwd);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	},
});

const LINK = ["link", "-y", "--no-env-pull"];
const INIT = ["init", "-y", "--no-agent-setup", "--no-config"];
const PROJECT = {
	orgId: "org-2",
	projectName: "test_project",
	regionId: "aws-us-east-2",
};
const CREATE = [
	"--org-id",
	PROJECT.orgId,
	"--project-name",
	PROJECT.projectName,
	"--region-id",
	PROJECT.regionId,
];
const PG_18 = ["--pg-version", "18"];
const params = (fields: object) => ["--params", JSON.stringify(fields)];

const options = (cwd: string) => ({
	cwd,
	mockDir: "project-version",
	output: "table" as const,
	snapshot: false,
	env: {
		CI: "true",
		CLAIMABLE_NEON_HOST: "http://127.0.0.1:1",
		NEON_OAUTH_HOST: "http://127.0.0.1:1",
	},
});
const contextFlags = (cwd: string) => [
	"--config-dir",
	join(cwd, "auth"),
	"--context-file",
	join(cwd, ".neon"),
];

describe("PostgreSQL version on project creation", () => {
	test.for([
		{
			label: "link flag",
			args: [...LINK, ...CREATE, ...PG_18],
			pgVersion: 18,
		},
		{
			label: "init flag",
			args: [...INIT, ...CREATE, ...PG_18],
			pgVersion: 18,
		},
		{
			label: "numeric link parameter",
			args: [...LINK, ...params({ ...PROJECT, pgVersion: 18 })],
			pgVersion: 18,
		},
		{
			label: "link flag overrides the parameter",
			args: [...LINK, ...params({ ...PROJECT, pgVersion: 17 }), ...PG_18],
			pgVersion: 18,
		},
		{ label: "link default", args: [...LINK, ...CREATE] },
		{ label: "init default", args: [...INIT, ...CREATE] },
	])("$label", async ({ args, pgVersion }, { testCliCommand, cwd }) => {
		const creates: RecordedRequest[] = [];
		await testCliCommand([...args, ...contextFlags(cwd)], {
			...options(cwd),
			onRequest: (request) => {
				if (request.method === "POST" && request.path === "/projects") {
					creates.push(request);
				}
			},
		});
		expect(creates.map((request) => request.body)).toEqual([
			{
				project: {
					org_id: PROJECT.orgId,
					name: PROJECT.projectName,
					region_id: PROJECT.regionId,
					branch: {},
					...(pgVersion === undefined
						? {}
						: { pg_version: pgVersion }),
				},
			},
		]);
		expect(readdirSync(cwd)).toContain(".neon");
	});

	test.for([
		{
			args: [...LINK, "--project-id", "test", ...PG_18],
			message: "only for new projects",
		},
		{
			args: [...LINK, ...params({ projectId: "test", pgVersion: 18 })],
			message: "only for new projects",
		},
		{
			args: [...LINK, "--branch", "main", ...PG_18],
			message: "only for new projects",
		},
		{
			args: [...LINK, ...PG_18],
			message: "requires --project-name and --region-id",
		},
		{
			args: [...LINK, ...CREATE, "--pg-version", "20"],
			message: "Invalid values",
		},
		{
			args: [...LINK, ...CREATE, "--pg-version"],
			message: "Not enough arguments",
		},
		{
			args: [...LINK, ...params({ ...PROJECT, pgVersion: "18" })],
			message: "--params.pgVersion",
		},
		{
			args: [...LINK, "--clear", ...params({ pgVersion: 18 })],
			message: "--clear",
		},
		{
			args: [
				...LINK,
				"--no-checks",
				"--org-id",
				"org-2",
				"--project-id",
				"test",
				"--branch",
				"main",
				...PG_18,
			],
			message: "--no-checks",
		},
		{
			args: [...INIT, "--project-id", "test", ...PG_18],
			message: "only for new projects",
		},
		{
			args: [...INIT, ...PG_18],
			message: "requires --project-name and --region-id",
		},
		{
			args: [...INIT, ...CREATE, "--pg-version", "20"],
			message: "Invalid values",
		},
		{
			args: [...INIT, ...CREATE, "--pg-version"],
			message: "Not enough arguments",
		},
		{
			args: [...INIT, "--claimable", ...PG_18],
			message: "Claimable projects do not support --pg-version",
		},
		{ args: [...INIT, "--no-link", ...PG_18], message: "--no-link" },
		{
			args: [...INIT, ...CREATE, ...PG_18],
			message: "neon login",
			apiKey: false as const,
		},
	])("rejects $args before writing or making requests", async ({
		args,
		message,
		apiKey,
	}, { testCliCommand, cwd }) => {
		const requests: RecordedRequest[] = [];
		const { stderr } = await testCliCommand(
			[...args, ...contextFlags(cwd)],
			{
				...options(cwd),
				apiKey,
				code: 1,
				onRequest: (request) => requests.push(request),
			},
		);
		const error = stderr
			.split("\n")
			.find((line) => line.startsWith("ERROR:"));
		expect(error).toContain(message);
		expect(requests).toEqual([]);
		expect(readdirSync(cwd)).toEqual([]);
	});

	test("init does not reuse an existing pin with --pg-version", async ({
		testCliCommand,
		cwd,
	}) => {
		const contextFile = join(cwd, ".neon");
		const existing = JSON.stringify({ projectId: "test" });
		writeFileSync(contextFile, existing);
		const { stderr } = await testCliCommand(
			[...INIT, ...PG_18, ...contextFlags(cwd)],
			{
				...options(cwd),
				code: 1,
			},
		);
		expect(stderr).toContain("This directory is already linked.");
		expect(readFileSync(contextFile, "utf8")).toBe(existing);
	});
});
