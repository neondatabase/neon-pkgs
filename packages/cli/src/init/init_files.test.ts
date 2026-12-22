import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { TemplateFile } from "./bootstrap.js";
import {
	forgetInitFiles,
	holdsOnlyInitFiles,
	mergeWithInitFiles,
	recordInitFiles,
} from "./init_files.js";

let root: string;
let dir: string;
let configDir: string;

const write = (path: string, content: string) => {
	const file = join(dir, path);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, content);
};

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "neon-init-files-"));
	dir = join(root, "app");
	configDir = join(root, "config");
	mkdirSync(dir);
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

describe("holdsOnlyInitFiles", () => {
	beforeEach(() => {
		write("package.json", "{}");
		write(".env.local", "DATABASE_URL=x\n");
		write(".agents/skills/neon/SKILL.md", "skill");
		write("node_modules/dep/index.js", "");
		mkdirSync(join(dir, ".git"));
		expect(recordInitFiles(configDir, dir)).toBe(true);
	});

	test("accepts the directory as init left it, and without a deleted file", () => {
		expect(holdsOnlyInitFiles(configDir, dir)).toBe(true);
		write("node_modules/dep/index.js", "rebuilt");
		write(".git/HEAD", "ref");
		rmSync(join(dir, "package.json"));
		expect(holdsOnlyInitFiles(configDir, dir)).toBe(true);
	});

	test.each([
		["a changed file", () => write(".env.local", "DATABASE_URL=y\n")],
		["a new file", () => write("README.md", "mine")],
		["a new file beside init's", () => write(".agents/mine.md", "mine")],
		["a new empty directory", () => mkdirSync(join(dir, "src"))],
		[
			"a file replaced by a link",
			() => {
				rmSync(join(dir, "package.json"));
				symlinkSync("../other.json", join(dir, "package.json"));
			},
		],
		["no record", () => forgetInitFiles(configDir, dir)],
		[
			"another config directory",
			() => {
				configDir = join(root, "other");
			},
		],
	])("refuses %s", (_case, change) => {
		change();
		expect(holdsOnlyInitFiles(configDir, dir)).toBe(false);
	});

	test("does not claim a file init never writes", () => {
		write("README.md", "written by someone else while init ran");
		recordInitFiles(configDir, dir);
		expect(holdsOnlyInitFiles(configDir, dir)).toBe(false);
	});
});

describe("mergeWithInitFiles", () => {
	const merge = (path: string, existing: string, template: string) => {
		write(path, existing);
		const file: TemplateFile = {
			kind: "file",
			path,
			bytes: Buffer.from(template),
			executable: false,
		};
		const [merged] = mergeWithInitFiles(dir, [file]);
		return merged?.kind === "file" ? merged.bytes.toString("utf8") : merged;
	};

	test("package.json keeps the template's fields and versions, and adds init's packages", () => {
		const template = `{
	"name": "app",
	"scripts": { "dev": "vite" },
	"dependencies": { "@neon/config": "1.18.0" },
	"devDependencies": { "tsx": "4.0.0" }
}
`;
		expect(
			merge(
				"package.json",
				'{ "dependencies": { "@neon/config": "^1.19.0", "@neon/env": "^2.0.0", "tsx": "^4.1.0" } }',
				template,
			),
		).toBe(`{
	"name": "app",
	"scripts": {
		"dev": "vite"
	},
	"dependencies": {
		"@neon/config": "1.18.0",
		"@neon/env": "^2.0.0"
	},
	"devDependencies": {
		"tsx": "4.0.0"
	}
}
`);
		expect(
			merge(
				"package.json",
				'{ "dependencies": { "tsx": "^4.1.0" } }',
				template,
			),
		).toBe(template);
	});

	test("env files keep the linked branch's values and the template's other lines", () => {
		expect(
			merge(
				".env.local",
				"DATABASE_URL=postgres://linked\nNEON_BRANCH=main\n",
				"# Set by the app\nAPP_ORIGIN=http://localhost\nDATABASE_URL=\n",
			),
		).toBe(
			"# Set by the app\nAPP_ORIGIN=http://localhost\nDATABASE_URL=postgres://linked\nNEON_BRANCH=main\n",
		);
	});

	test(".gitignore gains only the entries the template does not cover", () => {
		expect(
			merge(
				".gitignore",
				"node_modules\n.neon\n.env.local\n.mcp.json\n",
				"node_modules/\n.env*\n",
			),
		).toBe("node_modules/\n.env*\n.neon\n.mcp.json\n");
	});

	test("an agent's JSON config keeps both files' servers", () => {
		expect(
			JSON.parse(
				String(
					merge(
						".mcp.json",
						'{ "mcpServers": { "Neon": { "url": "n" } } }',
						'{ "mcpServers": { "app": { "url": "a" } } }',
					),
				),
			),
		).toEqual({ mcpServers: { app: { url: "a" }, Neon: { url: "n" } } });
	});

	test("installed agent files stay, also when the template puts files under a link", () => {
		expect(merge(".agents/skills/neon/SKILL.md", "new", "old")).toBe(
			undefined,
		);
		mkdirSync(join(dir, ".claude/skills"), { recursive: true });
		symlinkSync(
			"../../.agents/skills/neon",
			join(dir, ".claude/skills/neon"),
		);
		expect(
			mergeWithInitFiles(dir, [
				{
					kind: "file",
					path: ".claude/skills/neon/SKILL.md",
					bytes: Buffer.from("old"),
					executable: false,
				},
			]),
		).toEqual([]);
	});
});
