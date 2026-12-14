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
		writeFileSync(path, JSON.stringify({
			paths: { "/projects": { get: {} }, [retired]: { post: {} } },
			components: {
				schemas: {
					ProjectBranchLogRecord: { type: "object" },
					ProjectBranchLogsQueryResponse: {
						properties: { logs: { $ref: "#/components/schemas/ProjectBranchLogRecord" } },
					},
					Branch: { type: "object" },
				},
				responses: {
					ProjectBranchLogsCapacity: { description: "retired" },
					Other: { description: "live" },
				},
			},
			info: { title: "é" },
		}));
		execFileSync(process.execPath, [fileURLToPath(new URL("./filter-retired-log-operations.mjs", import.meta.url)), path]);
		const parsed = JSON.parse(readFileSync(path, "utf8"));
		expect(parsed.paths).toEqual({ "/projects": { get: {} } });
		expect(parsed.components.schemas).toEqual({ Branch: { type: "object" } });
		expect(parsed.components.responses).toEqual({ Other: { description: "live" } });
		expect(parsed.info.title).toBe("é");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("refuses to remove a retired schema referenced by a retained operation", () => {
	const dir = mkdtempSync(join(tmpdir(), "neon-spec-filter-"));
	try {
		const path = join(dir, "spec.json");
		const original = JSON.stringify({
			paths: {
				"/live": { get: { responses: { 200: { $ref: "#/components/schemas/ProjectBranchLogRecord" } } } },
			},
			components: { schemas: { ProjectBranchLogRecord: { type: "object" } } },
		});
		writeFileSync(path, original);
		expect(() => execFileSync(
			process.execPath,
			[fileURLToPath(new URL("./filter-retired-log-operations.mjs", import.meta.url)), path],
			{ stdio: "pipe" },
		)).toThrow();
		expect(readFileSync(path, "utf8")).toBe(original);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("does not expose retired management log components in the bundled spec", () => {
	const spec = JSON.parse(readFileSync(
		fileURLToPath(new URL("../spec/neon-openapi.json", import.meta.url)),
		"utf8",
	));
	for (const group of ["schemas", "responses"]) {
		expect(Object.keys(spec.components[group]).filter((name) =>
			name.startsWith("ProjectBranchLog"),
		)).toEqual([]);
	}
});
