import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { readDotenvFiles } from "./dotenv_files.js";

test("reads every dotenv file of the project, in each notation, and no other", () => {
	const root = mkdtempSync(join(tmpdir(), "neon-dotenv-files-"));
	onTestFinished(() => rmSync(root, { recursive: true }));
	const files = {
		".env": "A=1\nB: 2\nEMPTY=\nexport C='3'\nmy.key=4\n# D=5\n",
		".env.production.local": 'E="6"\n',
		"packages/api/.env": "F=7\n",
		".envrc": "NO=1\n",
		"node_modules/tool/.env": "NO=2\n",
		".next/.env": "NO=3\n",
		"clone/.git/HEAD": "",
		"clone/.env": "NO=4\n",
	};
	for (const [path, content] of Object.entries(files)) {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), content);
	}
	expect(Object.assign({}, ...readDotenvFiles(root))).toEqual({
		A: "1",
		B: "2",
		EMPTY: "",
		C: "3",
		"my.key": "4",
		E: "6",
		F: "7",
	});
	expect(readDotenvFiles(join(root, "missing"))).toEqual([]);
});
