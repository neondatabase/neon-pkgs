import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { projectScripts } from "./project_scripts.js";

let dir: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neon-scripts-"));
	writeFileSync(join(dir, "package-lock.json"), "{}");
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

const manifest = (content: object) =>
	writeFileSync(join(dir, "package.json"), JSON.stringify(content));

test("names the scripts that an app with @neon/vite has", () => {
	manifest({
		devDependencies: { "@neon/vite": "0.3.0" },
		scripts: { setup: "node setup.ts", dev: "vite" },
	});
	expect(projectScripts(dir)).toEqual({
		setup: "npm run setup",
		dev: "npm run dev",
	});
});

test("names none in another project, whose scripts can do anything", () => {
	expect(projectScripts(dir)).toEqual({});
	manifest({
		dependencies: { next: "16.0.0" },
		scripts: { setup: "husky", dev: "next dev", deploy: "vercel" },
	});
	expect(projectScripts(dir)).toEqual({});
});
