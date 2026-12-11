import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("removes retired paths from minified specs regardless of property position", () => {
	const dir = mkdtempSync(join(tmpdir(), "neon-spec-filter-"));
	try {
		const path = join(dir, "spec.json");
		const retired = "/projects/{project_id}/branches/{branch_id}/logs/query";
		writeFileSync(path, JSON.stringify({ paths: { "/projects": { get: {} }, [retired]: { post: {} } }, info: { title: "é" } }));
		execFileSync(process.execPath, [fileURLToPath(new URL("./filter-retired-log-operations.mjs", import.meta.url)), path]);
		const parsed = JSON.parse(readFileSync(path, "utf8"));
		expect(parsed.paths).toEqual({ "/projects": { get: {} } });
		expect(parsed.info.title).toBe("é");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
