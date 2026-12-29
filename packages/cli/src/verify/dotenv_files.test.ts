import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { dotenvLoads } from "./dotenv_files.js";
import { isolatedVars } from "./isolated_vars.js";

test("reads every dotenv file of the project, in each notation, and no other", () => {
	const root = mkdtempSync(join(tmpdir(), "neon-dotenv-files-"));
	onTestFinished(() => rmSync(root, { recursive: true }));
	const files = {
		".env": "A=1\nB: 2\nEMPTY=\nexport C='3'\nmy.key=4\n# D=5\n",
		".env.production.local": 'E="6"\n',
		"packages/api/.env": "F=7\n",
		".envrc": "NO=1\n",
		"node_modules/tool/.env": "NO=2\n",
		".config/.env": "G=8\n",
		"config/app.env": "H=9\n",
		".env.example": "NO=3\n",
		".env-sample": "NO=5\n",
		"clone/.git/HEAD": "",
		"clone/.env": "NO=4\n",
	};
	for (const [path, content] of Object.entries(files)) {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), content);
	}
	expect(Object.assign({}, ...dotenvLoads(root))).toEqual({
		A: "1",
		B: "2",
		EMPTY: "",
		C: "3",
		"my.key": "4",
		E: "6",
		F: "7",
		G: "8",
		H: "9",
	});
	expect(dotenvLoads(join(root, "missing"))).toEqual([]);
});

test("gives what each file, and those of a directory together, would set", () => {
	const root = mkdtempSync(join(tmpdir(), "neon-dotenv-loads-"));
	onTestFinished(() => rmSync(root, { recursive: true }));
	writeFileSync(join(root, ".env"), "A=base\nB=base\n");
	writeFileSync(join(root, ".env.local"), "A=local\n");
	writeFileSync(join(root, ".env.test"), "A=test\nC=test\n");
	writeFileSync(join(root, ".env.staging"), "C=staging\n");
	writeFileSync(join(root, "test.vars"), "D=listed\n");
	const loads = dotenvLoads(root, [join(root, "test.vars")]);
	for (const load of [
		{ A: "base", B: "base" },
		{ A: "local" },
		{ A: "test", C: "test" },
		{ D: "listed" },
		{ A: "test", B: "base", C: "test" },
		{ A: "local", B: "base", C: "staging" },
	]) {
		expect(loads).toContainEqual(load);
	}
});

test("a URL that only a tool without .env.local puts together is found", () => {
	const root = mkdtempSync(join(tmpdir(), "neon-dotenv-next-"));
	onTestFinished(() => rmSync(root, { recursive: true }));
	writeFileSync(join(root, ".env.test"), "PREFIX=ep-cool-lab\n");
	writeFileSync(
		join(root, ".env"),
		`URL=postgres://u:p@\${PREFIX}-a1b2c3d4.us-east-2.aws.neon.tech/neondb\n`,
	);
	writeFileSync(join(root, ".env.local"), "URL=postgres://localhost/app\n");
	const { blocked } = isolatedVars(
		{},
		{},
		{ stale: [], credentials: [], loads: dotenvLoads(root) },
	);
	expect(blocked).toEqual(["URL"]);
});
