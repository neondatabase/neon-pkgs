import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { variablesUnderBun } from "./bun.js";
import { runProjectChecks } from "./project_checks.js";

let cwd: string;
beforeEach(() => {
	cwd = mkdtempSync(join(tmpdir(), "neon-verify-bun-"));
	write("package.json", "{}");
	install("bun");
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

const write = (path: string, contents: string) => {
	mkdirSync(dirname(join(cwd, path)), { recursive: true });
	writeFileSync(join(cwd, path), contents);
};
const install = (name: string) => {
	mkdirSync(join(cwd, "node_modules"), { recursive: true });
	symlinkSync(
		resolve(import.meta.dirname, "../../node_modules", name),
		join(cwd, "node_modules", name),
	);
};

describe("the tests of a project", () => {
	const tests = async () =>
		(await runProjectChecks(cwd, {}, undefined)).find(
			({ name }) => name === "tests",
		);
	const bunTest = (body: string) =>
		`import { expect, test } from "bun:test"; test("it", () => { ${body} });`;

	test("run with bun test in a project that uses Bun", async () => {
		write("bun.lock", "");
		write("src/sum.test.ts", bunTest("expect(1 + 1).toBe(2);"));
		expect(await tests()).toEqual({ name: "tests", status: "ok" });
		write("src/sum.test.ts", bunTest("expect(1 + 1).toBe(3);"));
		expect(await tests()).toEqual({
			name: "tests",
			status: "fail",
			reason: "`bun test` exited with 1",
		});
	});

	test("run with Vitest where it is installed", async () => {
		write("bun.lock", "");
		install("vitest");
		write(
			"runner.test.js",
			'import { expect, test } from "vitest"; test("it", () => expect(process.versions.bun).toBeUndefined());',
		);
		expect(await tests()).toEqual({ name: "tests", status: "ok" });
	});

	test("need a command in any other project, and without a test file", async () => {
		const missing = {
			name: "tests",
			status: "inconclusive",
			reason: expect.stringMatching(
				/^vitest is not installed in this project\.\n.*pass a command after --/,
			),
		};
		write("package.json", '{ "packageManager": "bun@1.4.4" }');
		write("node_modules/other/index.test.js", bunTest(""));
		write("src/test.ts", "");
		expect(await tests()).toEqual(missing);

		write("index_test.ts", bunTest(""));
		expect(await tests()).toEqual({ name: "tests", status: "ok" });
		write("package.json", '{ "packageManager": "npm@11.0.0" }');
		write("bun.lock", "");
		expect(await tests()).toEqual(missing);
	});
});

test("Bun reports the variables that a test gets, and what is set or empty wins", async () => {
	write(".env", 'A=file\nCOLON: file\nFROM_SHELL="file"\n');
	write(".env.local", "LOCAL=file\n");
	write(
		".env.test",
		"HOST=one\nURL=x@$" + "{HOST}.y\nSET=file\nEMPTY=file\nCOPY=$SET\n",
	);
	write(".env.test.local", "HOST=two\n");
	write("bunfig.toml", 'preload = ["./preload.ts"]');
	write("preload.ts", 'throw new Error("ran");');
	const set = { SET: "parent", EMPTY: "" };
	const { seen } = await variablesUnderBun(cwd, set, undefined);
	const expected = {
		...set,
		A: "file",
		COLON: "file",
		FROM_SHELL: "file",
		HOST: "two",
		URL: "x@two.y",
		COPY: "parent",
	};
	expect(seen).toMatchObject(expected);
	expect(seen).not.toHaveProperty("LOCAL");

	rmSync(join(cwd, "bunfig.toml"));
	write("bun.lock", "");
	write(
		"env.test.ts",
		`import { spawnSync } from "node:child_process";
import { expect, test } from "bun:test";
const expected = ${JSON.stringify(expected)};
test("in the test", () => expect(process.env).toMatchObject(expected));
test("in a process that it starts", () => {
	const print = "console.log(JSON.stringify(process.env))";
	const { stdout } = spawnSync(process.execPath, ["-e", print], { encoding: "utf8" });
	expect(JSON.parse(stdout)).toMatchObject(expected);
});`,
	);
	expect(await runProjectChecks(cwd, set, undefined)).toContainEqual({
		name: "tests",
		status: "ok",
	});
});

test("the Bun of the command is asked, and one that the CLI can't find loads no file", async () => {
	write(".env", "NEON_API_KEY=file\nREPORTS_URL=file\n");
	const bun = join(cwd, "tools/bun");
	mkdirSync(join(cwd, "tools"));
	symlinkSync(realpathSync(join(cwd, "node_modules/bun/bin/bun.exe")), bun);
	rmSync(join(cwd, "node_modules/bun"));
	vi.stubEnv("PATH", dirname(process.execPath));
	try {
		const named = await variablesUnderBun(cwd, {}, [bun, "test"]);
		expect(named).toMatchObject({
			seen: { REPORTS_URL: "file" },
			needed: { NEON_API_KEY: "" },
		});
		const other = await variablesUnderBun(cwd, {}, ["npx", "bun", "test"]);
		expect(other.seen).toEqual({});
		write(
			"env.test.ts",
			'import { expect, test } from "bun:test"; test("it", () => expect(process.env.REPORTS_URL).toBeUndefined());',
		);
		expect(
			await runProjectChecks(cwd, other.needed, [bun, "test"]),
		).toMatchObject([{ status: "ok" }]);
	} finally {
		vi.unstubAllEnvs();
	}
});

test("nothing runs when Bun can't say which variables it loads", async () => {
	rmSync(join(cwd, "node_modules/bun"));
	write("node_modules/bun/package.json", '{ "bin": { "bun": "broken.js" } }');
	write("node_modules/bun/broken.js", "");
	await expect(variablesUnderBun(cwd, {}, undefined)).rejects.toThrow(
		"Could not ask Bun which variables it loads",
	);
});
