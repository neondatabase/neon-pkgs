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
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { assertBunVersion, readBunFiles, withoutEnvFiles } from "./bun.js";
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

const PRINT = "console.log(JSON.stringify(process.env))";

test("reads what Bun would load for a test, and leaves out what is set", async () => {
	write(".env", "A=file\nCOLON: file\nNEON_API_KEY=file\nNODE_ENV=file\n");
	write(".env.local", "LOCAL=file\n");
	write(
		".env.test",
		"HOST=one\nURL=x@$" + "{HOST}.y\nSET=file\nEMPTY=file\nCOPY=$SET\n",
	);
	write(".env.test.local", "HOST=two\n");
	write("bunfig.toml", 'preload = ["./preload.ts"]');
	write("preload.ts", 'throw new Error("ran");');
	write("bun.lock", "");
	const set = { SET: "parent", EMPTY: "" };
	const own = { A: "file", COLON: "file", HOST: "two", URL: "x@two.y" };
	for (const command of [undefined, ["npm", "test"], ["bun", "test"]]) {
		expect(await readBunFiles(cwd, set, command)).toEqual({
			added: { ...own, COPY: "parent" },
			raw: expect.objectContaining({
				...own,
				SET: "file",
				COPY: "file",
				NEON_API_KEY: "file",
			}),
		});
	}
});

test("asks the Bun that the command names, and none in a project without Bun", async () => {
	write(".env", "A=file\n");
	const bun = realpathSync(join(cwd, "node_modules/bun/bin/bun.exe"));
	rmSync(join(cwd, "node_modules/bun"));
	mkdirSync(join(cwd, "tools"));
	symlinkSync(bun, join(cwd, "tools/bun"));
	const { added } = await readBunFiles(cwd, {}, ["./tools/bun", "test"]);
	expect(added).toEqual({ A: "file" });
	expect(await readBunFiles(cwd, {}, ["npm", "test"])).toEqual({
		added: {},
		raw: {},
	});
});

test("no Bun loads a file by itself, wherever and however it starts", async () => {
	for (const folder of [".", "other"]) {
		for (const name of [".env", ".env.test", ".env.production"]) {
			write(join(folder, name), "FROM_FILE=file\n");
		}
	}
	write("bun.lock", "");
	write(
		"env.test.ts",
		`import { spawnSync } from "node:child_process";
import { expect, test } from "bun:test";
test("it", () => {
	expect(process.env.FROM_FILE).toBeUndefined();
	expect(process.env.PRELOADED).toBe("yes");
	for (const cwd of [".", "other"]) for (const NODE_ENV of ["test", "production", ""]) {
		const env = { ...process.env, NODE_ENV };
		const { stdout } = spawnSync(process.execPath, ["-e", ${JSON.stringify(PRINT)}], { cwd, env, encoding: "utf8" });
		expect(JSON.parse(stdout)).not.toHaveProperty("FROM_FILE");
	}
});`,
	);
	write("setup.ts", 'process.env.PRELOADED = "yes";');
	const preload = `--preload=${join(cwd, "setup.ts")}`;
	expect(
		await runProjectChecks(cwd, withoutEnvFiles(preload), undefined),
	).toContainEqual({ name: "tests", status: "ok" });
	expect(withoutEnvFiles(`--env-file=.env ${preload}`)).toEqual({
		BUN_OPTIONS: "--no-env-file",
	});
	// What follows a `--` is no option.
	expect(withoutEnvFiles("--smol --")).toEqual({
		BUN_OPTIONS: "--no-env-file --smol --",
	});
});

test("nothing runs when Bun gives no answer", async () => {
	rmSync(join(cwd, "node_modules/bun"));
	write("node_modules/bun/package.json", '{ "bin": { "bun": "broken.js" } }');
	write("node_modules/bun/broken.js", "");
	for (const ask of [
		readBunFiles(cwd, {}, undefined),
		assertBunVersion(cwd, undefined),
	]) {
		await expect(ask).rejects.toThrow("Could not run Bun for the checks.");
	}
});
