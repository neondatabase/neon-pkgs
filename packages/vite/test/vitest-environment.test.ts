import { spawn } from "node:child_process";
import { once } from "node:events";
import { rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { text } from "node:stream/consumers";
import { expect, test } from "vitest";
import { branch, copyFixture, writeDotenv } from "./app";

const config = (env: string) => `import { neon } from "@neon/vite";
import { loadEnv } from "vite";
import { defineConfig } from "vitest/config";

export default defineConfig({
	plugins: [neon()],
	test: { include: ["verify.test.ts"], env: ${env} },
});
`;

/** Prints the database that a test of the app would write to. */
const appTest = `import { test } from "vitest";
test("writes", () => console.log("the test uses", process.env.NEON_BRANCH_ID, process.env.DATABASE_URL));
`;

/** Every variable of a branch other than the one in `.env.local`. */
const otherBranch = {
	DATABASE_URL: "postgres://user:secret@other.example.com/neondb",
	DATABASE_URL_UNPOOLED: "postgres://user:secret@other-direct.example.com/db",
	NEON_BRANCH: "other",
	NEON_BRANCH_ID: "br-other-1",
	NEON_FUNCTION_HOST_SUFFIX: branch.NEON_FUNCTION_HOST_SUFFIX,
};

async function testApp(env = 'loadEnv("test", import.meta.dirname, "")') {
	const root = await copyFixture();
	await writeFile(join(root, "vite.config.ts"), config(env));
	await writeFile(join(root, "verify.test.ts"), appTest);
	return root;
}

const vitest = join(
	dirname(createRequire(import.meta.url).resolve("vitest/package.json")),
	"vitest.mjs",
);

/** Runs `vitest run` in `root`, from a shell that exported `variables`. */
async function runTests(root: string, variables: Record<string, string> = {}) {
	const { PATH = "", HOME = "" } = process.env;
	const child = spawn(process.execPath, [vitest, "run"], {
		cwd: root,
		env: { PATH, HOME, NO_COLOR: "1", ...variables },
	});
	const [output, errors, [code]] = await Promise.all([
		text(child.stdout),
		text(child.stderr),
		once(child, "exit"),
	]);
	return { code, output: output + errors };
}

test("a variable of the shell that would replace one of the linked branch stops the tests", async () => {
	const root = await testApp();
	const { DATABASE_URL, NEON_BRANCH_ID } = otherBranch;
	const { code, output } = await runTests(root, { DATABASE_URL });
	expect(output).toContain(
		"Your environment overrides DATABASE_URL with a value that is not the linked branch's. Unset it, or run `neon env pull` when the environment is right. To test on another database, set it in test.env or in a loaded .env.test.local instead.",
	);
	expect(output).not.toMatch(/the test uses|secret|pass@/);
	expect(code).toBe(1);

	// The rest would come from `.env.local`.
	const partly = await runTests(root, { NEON_BRANCH_ID });
	expect(partly.output).toContain("overrides NEON_BRANCH_ID with");
	expect(partly.code).toBe(1);

	// `.env.local` can lack some too, and NEON_ENV_SOURCE needs them all.
	const incomplete = await testApp();
	await writeDotenv(incomplete, {
		DATABASE_URL: branch.DATABASE_URL,
		NEON_BRANCH_ID: branch.NEON_BRANCH_ID,
	});
	const both = await runTests(incomplete, {
		DATABASE_URL,
		NEON_BRANCH_ID: branch.NEON_BRANCH_ID,
	});
	expect(both.output).toContain("overrides DATABASE_URL with");
	expect(both.output).not.toContain("NEON_ENV_SOURCE");

	// An app can load only what its tests need.
	const databases = await testApp(
		'(({ DATABASE_URL, DATABASE_URL_UNPOOLED }) => ({ DATABASE_URL, DATABASE_URL_UNPOOLED }))(loadEnv("test", import.meta.dirname, ""))',
	);
	const selected = await runTests(databases, { DATABASE_URL });
	expect(selected.output).toContain("overrides DATABASE_URL with");
	expect(selected.code).toBe(1);
});

test.each<[string, Record<string, string>, string]>([
	["the linked branch", {}, branch.DATABASE_URL],
	[
		"the linked branch, exported",
		{ DATABASE_URL: branch.DATABASE_URL },
		branch.DATABASE_URL,
	],
	[
		"a branch that the environment has every variable of",
		otherBranch,
		otherBranch.DATABASE_URL,
	],
	[
		"a branch without one of the services, whose variable is empty",
		{ ...otherBranch, DATABASE_URL_UNPOOLED: "" },
		otherBranch.DATABASE_URL,
	],
])("the tests run on %s", async (_, variables, database) => {
	const { code, output } = await runTests(await testApp(), variables);
	expect(output).toContain(`the test uses`);
	expect(output).toContain(database);
	expect(code).toBe(0);
});

const useEnvironment = { NEON_ENV_SOURCE: "process" };

test("a complete environment with another database names NEON_ENV_SOURCE, which allows it", async () => {
	const root = await testApp();
	const complete = { ...branch, DATABASE_URL: otherBranch.DATABASE_URL };
	const refused = await runTests(root, complete);
	expect(refused.output).toContain(
		"when the environment is right. To use only the environment, set NEON_ENV_SOURCE=process.",
	);
	expect(refused.output).not.toContain(".env.test.local");
	expect(refused.code).toBe(1);

	const allowed = await runTests(root, { ...complete, ...useEnvironment });
	expect(allowed.output).toContain(
		`the test uses ${branch.NEON_BRANCH_ID} ${otherBranch.DATABASE_URL}`,
	);
	expect(allowed.code).toBe(0);
});

test("NEON_ENV_SOURCE=process never fills a gap of the tests from .env.local", async () => {
	const root = await testApp();
	const { DATABASE_URL } = otherBranch;
	const variables = { DATABASE_URL, ...useEnvironment };
	const { code, output } = await runTests(root, variables);
	expect(output).toContain(
		"the environment does not set DATABASE_URL_UNPOOLED, NEON_BRANCH, NEON_BRANCH_ID, NEON_FUNCTION_HOST_SUFFIX.",
	);
	expect(output).not.toMatch(
		/the test uses|environment overrides|secret|pass@/,
	);
	expect(code).toBe(1);
});

test("NEON_ENV_SOURCE=process refuses a file that wins over the environment", async () => {
	const root = await testApp(
		'{ DATABASE_URL: loadEnv("test", import.meta.dirname, "").FILE_URL }',
	);
	const files = { ...branch, FILE_URL: branch.DATABASE_URL };
	await writeDotenv(root, files);
	const variables = { ...otherBranch, ...useEnvironment };
	const { code, output } = await runTests(root, variables);
	expect(output).toContain(
		'NEON_ENV_SOURCE is "process", but test.env takes DATABASE_URL from a dotenv file.',
	);
	expect(output).not.toMatch(/the test uses|secret|pass@/);
	expect(code).toBe(1);
});

test.each<[string, Record<string, string>]>([
	["neon verify", otherBranch],
	[
		"neon verify, for a branch without one of the services",
		{ ...otherBranch, DATABASE_URL_UNPOOLED: "" },
	],
])("NEON_ENV_SOURCE=process works with the variables of %s", async (_, variables) => {
	const { code, output } = await runTests(await testApp(), {
		...variables,
		...useEnvironment,
	});
	expect(output).toContain(otherBranch.DATABASE_URL);
	expect(code).toBe(0);
});

test("NEON_ENV_SOURCE=process works in CI, and with a test database in .env.test.local", async () => {
	const ci = await testApp();
	await rm(join(ci, ".env.local"));
	const { DATABASE_URL, ...rest } = otherBranch;
	const variables = { DATABASE_URL, ...useEnvironment };
	expect((await runTests(ci, variables)).output).toContain(DATABASE_URL);

	const root = await testApp();
	await writeFile(
		join(root, ".env.test.local"),
		`DATABASE_URL="${DATABASE_URL}"\n`,
	);
	const { code, output } = await runTests(root, {
		...rest,
		...useEnvironment,
	});
	expect(output).toContain(DATABASE_URL);
	expect(code).toBe(0);
});

test("the tests run in CI, where only the environment has the variables", async () => {
	const root = await testApp();
	await rm(join(root, ".env.local"));
	const { DATABASE_URL } = otherBranch;
	const { code, output } = await runTests(root, { DATABASE_URL });
	expect(output).toContain(`the test uses undefined ${DATABASE_URL}`);
	expect(code).toBe(0);
});

test("the same for an app that loads the file into the environment", async () => {
	const root = await testApp("{}");
	const path = join(root, "vite.config.ts");
	await writeFile(
		path,
		`${config("{}")}\nprocess.loadEnvFile(".env.local");\n`,
	);
	const { DATABASE_URL } = otherBranch;
	const { code, output } = await runTests(root, { DATABASE_URL });
	expect(output).toContain("overrides DATABASE_URL with");
	expect(code).toBe(1);
	expect((await runTests(root)).output).toContain(branch.DATABASE_URL);
});

test("a test database in .env.test.local or vite.config.ts is on purpose", async () => {
	const root = await testApp();
	const { DATABASE_URL } = otherBranch;
	await writeFile(
		join(root, ".env.test.local"),
		`DATABASE_URL="${DATABASE_URL}"\n`,
	);
	expect((await runTests(root)).output).toContain(DATABASE_URL);

	const configured = await testApp(
		`{ ...loadEnv("test", import.meta.dirname, ""), DATABASE_URL: "${DATABASE_URL}" }`,
	);
	expect((await runTests(configured)).output).toContain(DATABASE_URL);
});

test("tests that do not load .env.local can use any database", async () => {
	const root = await testApp("{}");
	const { DATABASE_URL, NEON_BRANCH_ID } = otherBranch;
	const { code, output } = await runTests(root, {
		DATABASE_URL,
		NEON_BRANCH_ID,
	});
	expect(output).toContain(`the test uses ${NEON_BRANCH_ID} ${DATABASE_URL}`);
	expect(code).toBe(0);
});
