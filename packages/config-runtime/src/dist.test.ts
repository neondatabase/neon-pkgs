import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const distDir = join(packageRoot, "dist");

const walkFiles = (dir: string): string[] => {
	const out: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const fullPath = join(dir, entry.name);
		if (entry.isDirectory()) {
			out.push(...walkFiles(fullPath));
		} else if (entry.isFile()) {
			out.push(relative(packageRoot, fullPath).replaceAll("\\", "/"));
		}
	}
	return out;
};

const distFiles = (): string[] => {
	if (!existsSync(distDir)) {
		throw new Error(
			`No ${distDir}. Run \`pnpm --filter @neon/config-runtime build\` before this test.`,
		);
	}
	return walkFiles(distDir);
};

describe("@neon/config-runtime dist packaging", () => {
	it("excludes test and type-test files from dist/", () => {
		const testFiles = distFiles().filter((file) =>
			/\.test(-d)?\./.test(file.split("/").at(-1) ?? ""),
		);
		expect(testFiles).toEqual([]);
	});

	it("does not bundle devDependencies into dist/node_modules/", () => {
		const vendored = distFiles().filter((file) =>
			file.split("/").includes("node_modules"),
		);
		expect(vendored).toEqual([]);
	});

	it("emits every file declared in package.json exports", () => {
		const manifest = JSON.parse(
			readFileSync(join(packageRoot, "package.json"), "utf8"),
		) as {
			exports: Record<string, Record<string, string>>;
		};
		const targets = new Set(
			Object.values(manifest.exports).flatMap((entry) =>
				Object.values(entry),
			),
		);
		for (const target of targets) {
			expect(existsSync(join(packageRoot, target))).toBe(true);
		}
	});
});
