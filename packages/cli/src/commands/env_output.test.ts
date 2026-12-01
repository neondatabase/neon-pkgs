import { homedir } from "node:os";
import { join } from "node:path";
import stripAnsi from "strip-ansi";
import { describe, expect, test } from "vitest";
import { displayPath, formatPulledEnv } from "./env_output.js";

const cwd = "/work/my-app";

describe("formatPulledEnv", () => {
	test("groups keys by service in canonical order and marks only freshly issued values", () => {
		const out = formatPulledEnv(
			{
				status: "written",
				written: [
					"NEON_AI_GATEWAY_BASE_URL",
					"NEON_FUNCTION_HOST_SUFFIX",
					"AWS_REGION",
					"NEON_BRANCH",
					"DATABASE_URL_UNPOOLED",
					"NEON_BRANCH_ID",
					"AWS_ACCESS_KEY_ID",
					"DATABASE_URL",
					"NEON_AI_GATEWAY_TOKEN",
				],
				files: [
					{
						file: "/work/my-app/.env.local",
						removed: ["NEON_AUTH_BASE_URL", "NEON_AUTH_JWKS_URL"],
					},
				],
				credential: {
					issued: true,
					keys: ["AWS_ACCESS_KEY_ID", "NEON_AI_GATEWAY_TOKEN"],
					fresh: ["NEON_AI_GATEWAY_TOKEN"],
					revoked: ["neon-env-old"],
					superseded: [],
				},
			},
			cwd,
		);
		expect(out).toBe(
			[
				"Pulled 9 Neon variables into .env.local",
				"  Postgres        DATABASE_URL, DATABASE_URL_UNPOOLED",
				"  Branch          NEON_BRANCH, NEON_BRANCH_ID",
				"  Functions       NEON_FUNCTION_HOST_SUFFIX",
				"  Object Storage  AWS_ACCESS_KEY_ID, AWS_REGION",
				"  AI Gateway      NEON_AI_GATEWAY_TOKEN*, NEON_AI_GATEWAY_BASE_URL",
				"  Removed         NEON_AUTH_BASE_URL, NEON_AUTH_JWKS_URL (not produced by this pull)",
				"  * new credential value",
				"Revoked the credential it replaced (neon-env-old).",
				"",
			].join("\n"),
		);
	});
});

test("points removed per-function URLs at functionBaseUrl", () => {
	const out = formatPulledEnv(
		{
			status: "written",
			written: ["NEON_FUNCTION_HOST_SUFFIX"],
			files: [
				{
					file: "/work/my-app/.env.local",
					removed: ["NEON_FUNCTION_HELLO_BASE_URL"],
				},
			],
		},
		cwd,
	);
	expect(out).toBe(
		[
			"Pulled 1 Neon variable into .env.local",
			"  Functions       NEON_FUNCTION_HOST_SUFFIX",
			"  Removed         NEON_FUNCTION_HELLO_BASE_URL (not produced by this pull)",
			'                  Use functionBaseUrl("<slug>") from @neon/env instead.',
			"",
		].join("\n"),
	);
});

describe("formatPulledEnv with a branch", () => {
	const outcome = {
		status: "written" as const,
		written: ["DATABASE_URL"],
		files: [{ file: "/work/my-app/.env.local", removed: [] }],
	};
	const branch = {
		branchId: "br-dev-1",
		branchName: "dev",
		usedDefault: false,
	};

	test("names the branch in the heading", () => {
		expect(stripAnsi(formatPulledEnv(outcome, cwd, branch))).toBe(
			"Pulled 1 Neon variable into .env.local from branch dev (br-dev-1)\n  Postgres        DATABASE_URL\n",
		);
	});

	test("marks the project default when no branch was named", () => {
		expect(
			stripAnsi(
				formatPulledEnv(outcome, cwd, { ...branch, usedDefault: true }),
			),
		).toContain("from branch dev (br-dev-1, project default)");
	});
});

describe("formatPulledEnv with several files", () => {
	test("lists every file and names the file each removal and warning applies to", () => {
		const out = formatPulledEnv(
			{
				status: "written",
				written: ["DATABASE_URL", "DATABASE_URL_UNPOOLED"],
				files: [
					{ file: "/work/my-app/apps/api/.env.local", removed: [] },
					{
						file: "/work/my-app/apps/web/.env.local",
						removed: ["NEON_AUTH_BASE_URL"],
					},
					{
						file: "/work/my-app/packages/database/.env",
						removed: [],
						staleStorage: true,
					},
				],
			},
			cwd,
		);
		expect(out).toBe(
			[
				"Pulled 2 Neon variables into 3 files",
				"  Files           apps/api/.env.local",
				"                  apps/web/.env.local",
				"                  packages/database/.env",
				"  Postgres        DATABASE_URL, DATABASE_URL_UNPOOLED",
				"  Removed         NEON_AUTH_BASE_URL from apps/web/.env.local (not produced by this pull)",
				"                  The AWS_* values already in packages/database/.env were not updated and may belong to another branch.",
				"",
			].join("\n"),
		);
	});
});

describe("displayPath", () => {
	test("is relative inside cwd and absolute outside it", () => {
		expect(displayPath("/work/my-app/config/.neon", cwd)).toBe(
			"config/.neon",
		);
		expect(displayPath("/elsewhere/.neon", cwd)).toBe("/elsewhere/.neon");
		expect(displayPath(join(homedir(), "other", ".neon"), cwd)).toBe(
			"~/other/.neon",
		);
	});
});
