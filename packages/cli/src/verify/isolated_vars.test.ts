import { expect, test } from "vitest";
import { isolatedVars, withConnection } from "./isolated_vars.js";

const parentHost = "ep-cool-lab-a1b2c3d4";
const childHost = "ep-calm-sea-e5f6a7b8";

test("tests get the variables of the temporary branch, and nothing of another one", () => {
	const project = {
		DATABASE_URL: `postgres://u:parent-password@${parentHost}-pooler.us-east-2.aws.neon.tech/neondb`,
		NEON_BRANCH_ID: "br-parent",
		NEON_REALTIME_SECRET: "parent-realtime-secret",
		NEON_DATA_API_URL: "https://parent.example.com/rest/v1",
		AWS_REGION: "us-east-2",
		// The same things under names of the project.
		PRISMA_URL: `postgres://u:p@${parentHost}.us-east-2.aws.neon.tech/neondb`,
		SIGNING_KEY: "parent-realtime-secret",
		PGPASSWORD: "parent-password",
		OLD_PASSWORD: "inherited-password",
		NEON_API_KEY: "napi_key",
		API_URL:
			"https://br-cool-lab-a1b2c3d4-api.compute.c-2.us-east-2.aws.neon.tech",
		// About neither.
		NODE_PATH: "/code/ep-data-model-frontend/lib",
		PATH: "/opt/ep-test-tools-v2/bin:/usr/bin",
		DEMO_ORIGIN: "https://ep-demo-app-42.example.org",
		APP_ORIGIN: "https://br-parent-web.example.com",
		BUCKET_REGION: "us-east-2",
		LOCAL_DATABASE_URL: "postgres://localhost/test",
		COOKIE_SECRET: "kept",
		EMPTY: "",
	};
	const vars = {
		DATABASE_URL: `postgres://u:p@${childHost}-pooler.us-east-2.aws.neon.tech/neondb`,
		NEON_BRANCH_ID: "br-child",
		NEON_REALTIME_SECRET: "child-realtime-secret",
		AWS_REGION: "us-east-2",
	};
	expect(
		isolatedVars(project, vars, {
			stale: ["NEON_DATA_API_URL"],
			credentials: ["inherited-password", "napi_key", ""],
		}),
	).toEqual({
		vars: {
			...vars,
			NEON_DATA_API_URL: "https://blocked-by-neon-verify.invalid",
			PRISMA_URL: "postgres://blocked-by-neon-verify.invalid",
			SIGNING_KEY: "blocked-by-neon-verify",
			PGPASSWORD: "blocked-by-neon-verify",
			OLD_PASSWORD: "blocked-by-neon-verify",
			NEON_API_KEY: "blocked-by-neon-verify",
			API_URL: "https://blocked-by-neon-verify.invalid",
		},
		blocked: [
			"NEON_DATA_API_URL",
			"PRISMA_URL",
			"SIGNING_KEY",
			"PGPASSWORD",
			"OLD_PASSWORD",
			"NEON_API_KEY",
			"API_URL",
		],
	});
});

test("a credential that only a file has is one too, also under another name", () => {
	const url = (host: string, password: string) =>
		`postgres://u:${password}@${host}.us-east-2.aws.neon.tech/neondb`;
	expect(
		isolatedVars(
			{
				OPENAI_API_KEY: "file-token",
				DB_PASS: "file-password",
				OWN: "x",
			},
			{
				NEON_AI_GATEWAY_TOKEN: "child-token",
				DATABASE_URL: url(childHost, "p"),
			},
			{
				stale: [],
				credentials: [],
				loads: [
					{
						NEON_AI_GATEWAY_TOKEN: "file-token",
						DATABASE_URL: url(parentHost, "file-password"),
					},
				],
			},
		).blocked,
	).toEqual(["OPENAI_API_KEY", "DB_PASS"]);
});

test("a variable that already names the temporary branch stays", () => {
	const url = `postgres://u:p@${childHost}.us-east-2.aws.neon.tech/neondb`;
	const vars = { DATABASE_URL: url };
	expect(
		isolatedVars({ COPY: url }, vars, {
			stale: [],
			credentials: ["inherited-password", "napi_key", ""],
		}),
	).toEqual({
		vars,
		blocked: [],
	});
});

test("the tests use the database and role of the migrations, with the new password", () => {
	const host = `${childHost}-pooler.us-east-2.aws.neon.tech`;
	expect(
		withConnection(
			{
				DATABASE_URL: `postgresql://owner:old@${host}/neondb?sslmode=require`,
				NEON_BRANCH: "verify",
			},
			new URL(`postgresql://app_role:new@${childHost}.example/app`),
		),
	).toEqual({
		DATABASE_URL: `postgresql://app_role:new@${host}/app?sslmode=require`,
		NEON_BRANCH: "verify",
	});
});

test("the password of a local database is not a credential of the linked branch", () => {
	const project = {
		DATABASE_URL: "postgres://postgres:test@localhost:5432/test",
		NODE_ENV: "test",
	};
	const vars = {
		DATABASE_URL: `postgres://u:p@${childHost}.us-east-2.aws.neon.tech/neondb`,
	};
	expect(
		isolatedVars(project, vars, {
			stale: [],
			credentials: ["inherited-password", "napi_key", ""],
		}).blocked,
	).toEqual([]);
});

const url = (host: string, more = "") =>
	`postgres://u:shared@${host}.us-east-2.aws.neon.tech/neondb${more}`;
const isolate = (
	project: Record<string, string>,
	loads: Record<string, string>[] = [],
	computes: string[] = [],
) =>
	isolatedVars(
		project,
		{
			DATABASE_URL: url(childHost),
			NEON_BRANCH_ID: "br-calm-sea-e5f6a7b9",
		},
		{ stale: [], credentials: [], loads, computes },
	);

test("a variable that is put together from parts is one that reaches another branch", () => {
	const parts = {
		HOST_ID: parentHost,
		SPLIT: `postgres://u:x@\${HOST_ID}.us-east-2.aws.neon.tech/neondb`,
		BARE: "postgres://u:x@$HOST_ID.us-east-2.aws.neon.tech/neondb",
		FALLBACK: `postgres://u:x@\${UNSET:-${parentHost}}.us-east-2.aws.neon.tech/neondb`,
		OPTION: `postgres://u:x@us-east-2.aws.neon.tech/neondb?options=endpoint%3D${parentHost}`,
		UPPER: url(parentHost).toUpperCase(),
		ENCODED: encodeURIComponent(url(parentHost)),
	};
	expect(isolate(parts).blocked).toEqual(Object.keys(parts));
	expect(isolate({}, [parts]).blocked).toEqual(Object.keys(parts));
});

test("a file that the tests may load can't add a variable, or replace a safe one", () => {
	const { vars, blocked } = isolate(
		{ REPORTS_URL: "postgres://localhost/test" },
		[
			{ REPORTS_URL: url(parentHost), PROD_URL: url(parentHost) },
			{ DEBUG: "1" },
		],
	);
	expect(blocked).toEqual(["PROD_URL"]);
	expect(vars).toMatchObject({
		REPORTS_URL: "postgres://localhost/test",
		PROD_URL: "postgres://blocked-by-neon-verify.invalid",
	});
	expect(vars).not.toHaveProperty("DEBUG");
});

test("the branch's own connections stay, also with the password that its parent has", () => {
	const replica = "ep-warm-hill-c9d8e7f6";
	const project = {
		DATABASE_URL: url(parentHost),
		DIRECT_URL: url(childHost, "?sslmode=verify-full"),
		REPLICA_URL: url(replica),
		PGPASSWORD: "shared",
	};
	expect(isolate(project, [], [replica]).blocked).toEqual([]);
	expect(isolate(project).blocked).toEqual(["REPLICA_URL"]);
});

test("references count within one load, whatever another directory sets", () => {
	const app = {
		DB_HOST: "ep-cool-lab",
		DB_SUFFIX: "a1b2c3d4",
		REPORTS_URL: `postgres://u:x@\${DB_HOST}-\${DB_SUFFIX}.us-east-2.aws.neon.tech/neondb`,
	};
	const sibling = { DB_HOST: "localhost", DB_SUFFIX: "" };
	expect(isolate({}, [app, sibling]).blocked).toEqual(["REPORTS_URL"]);
	expect(isolate(sibling, [app]).blocked).toEqual(["REPORTS_URL"]);
});

test("a placeholder for a credential empties nothing else", () => {
	const loads = [{ DATABASE_URL: url(parentHost).replace("shared", "test") }];
	expect(isolate({ NODE_ENV: "test" }, loads).blocked).toEqual([]);
});

test("a local database that another package uses is no credential", () => {
	const local = "postgres://localhost:5432/app";
	const project = { LOCAL_URL: local, COPY_URL: `${local}_test` };
	expect(isolate(project, [{ DATABASE_URL: local }]).blocked).toEqual([]);
});
