import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { compileBytecode } from "./bytecode.js";
import { findTestPython, PYTHON_SKIP_REASON, writeTree } from "./test-utils.js";

const python = findTestPython();

let root: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "neon-bytecode-"));
});
afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

const tree = (files: Record<string, string>) => writeTree(root, files);

const pycOf = (source: string) => {
	const parts = source.split("/");
	const name = (parts.pop() ?? "").replace(/\.py$/, ".cpython-314.pyc");
	return join(root, ...parts, "__pycache__", name);
};

describe.skipIf(python === undefined)(
	`compileBytecode ${python ? "" : PYTHON_SKIP_REASON}`,
	() => {
		const compile = (concurrency?: number) =>
			compileBytecode({
				python: python ?? "python3.14",
				directories: [{ path: root, recordedAs: "/opt/function" }],
				...(concurrency === undefined ? {} : { concurrency }),
			});

		test("writes unchecked-hash .pyc files next to the sources", async () => {
			tree({
				"main.py": "app = 1\n",
				"pkg/__init__.py": "",
				"pkg/mod.py": "x = 2\n",
			});
			const result = await compile();
			expect(result).toEqual({ compiled: 3, failed: [] });
			for (const source of ["main.py", "pkg/__init__.py", "pkg/mod.py"]) {
				const header = readFileSync(pycOf(source)).subarray(0, 8);
				// PEP 552: flags word 0b01 is hash-based without checking the source.
				expect(header.readUInt32LE(4)).toBe(0b01);
			}
		});

		test("records the path in the VM, not this machine's", async () => {
			tree({ "pkg/mod.py": "def f():\n    raise ValueError('x')\n" });
			await compile();
			const pyc = readFileSync(pycOf("pkg/mod.py"));
			expect(pyc.includes(Buffer.from("/opt/function/pkg/mod.py"))).toBe(
				true,
			);
			expect(pyc.includes(Buffer.from(root))).toBe(false);
		});

		test("skips a file that isn't valid Python 3.14 and reports it", async () => {
			tree({ "main.py": "app = 1\n", "legacy.py": "print 'hello'\n" });
			const result = await compile();
			expect(result.compiled).toBe(1);
			expect(result.failed).toHaveLength(1);
			expect(result.failed[0]?.file).toBe(join(root, "legacy.py"));
			expect(result.failed[0]?.message).toMatch(/print/);
			expect(existsSync(pycOf("legacy.py"))).toBe(false);
			expect(existsSync(pycOf("main.py"))).toBe(true);
		});

		test("leaves __pycache__ directories alone", async () => {
			tree({ "main.py": "", "__pycache__/stray.py": "def (:\n" });
			const result = await compile();
			expect(result).toEqual({ compiled: 1, failed: [] });
		});

		test("spreads many files over several helper processes", async () => {
			const files: Record<string, string> = {};
			for (let i = 0; i < 1000; i++) files[`pkg/m${i}.py`] = `x = ${i}\n`;
			tree(files);
			const result = await compile(3);
			expect(result).toEqual({ compiled: 1000, failed: [] });
			expect(existsSync(pycOf("pkg/m999.py"))).toBe(true);
		}, 60_000);

		test("a .pyc it writes is used by Python without recompiling", async () => {
			tree({ "mod.py": "VALUE = 42\n" });
			await compile();
			// Make the source unreadable-as-changed: an unchecked hash means Python trusts the
			// .pyc even when the source no longer matches it.
			writeFileSync(join(root, "mod.py"), "VALUE = 0\n");
			const run = spawnSync(
				python ?? "python3.14",
				[
					"-I",
					"-c",
					"import sys; sys.path.insert(0, sys.argv[1]); import mod; print(mod.VALUE)",
					root,
				],
				{ encoding: "utf8" },
			);
			expect(run.stdout.trim()).toBe("42");
		});
	},
);
