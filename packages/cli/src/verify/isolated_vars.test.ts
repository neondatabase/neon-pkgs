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
		// About neither.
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
			inheritedPassword: "inherited-password",
		}),
	).toEqual({
		vars: {
			...vars,
			NEON_DATA_API_URL: "",
			PRISMA_URL: "",
			SIGNING_KEY: "",
			PGPASSWORD: "",
			OLD_PASSWORD: "",
		},
		emptied: [
			"NEON_DATA_API_URL",
			"PRISMA_URL",
			"SIGNING_KEY",
			"PGPASSWORD",
			"OLD_PASSWORD",
		],
	});
});

test("a variable that already names the temporary branch stays", () => {
	const url = `postgres://u:p@${childHost}.us-east-2.aws.neon.tech/neondb`;
	const vars = { DATABASE_URL: url };
	expect(
		isolatedVars({ COPY: url }, vars, {
			stale: [],
			inheritedPassword: "inherited-password",
		}),
	).toEqual({
		vars,
		emptied: [],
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
