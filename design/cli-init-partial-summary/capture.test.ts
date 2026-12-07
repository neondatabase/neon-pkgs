// Design capture for the `neon init -y` dependency-install failure summary.
// Copy to packages/cli/src/commands/zz_capture.test.ts, run with vitest, then delete.
// Runs the real `neon init -y` handler with synthetic link/config steps. With
// CAPTURE_MODE=deps (default) the package install fails after the plugin install,
// link and neon.ts write succeed; with CAPTURE_MODE=envpull the install succeeds
// and the env pull fails (the existing summary, for comparison).
// NEON_DESIGN_VARIANT=a|b selects the prototype rows in src/init/run.ts.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, vi } from "vitest";
import { ConfigInstallFailed } from "./config.js";

test("capture", async () => {
	vi.stubEnv("CI", "true");
	const mode = process.env.CAPTURE_MODE ?? "deps";
	const cwd = mkdtempSync(join(tmpdir(), "my-app-"));
	writeFileSync(join(cwd, "package.json"), "{}\n");
	const contextFile = join(cwd, ".neon");
	const writes: string[] = [];
	vi.spyOn(process.stdout, "write").mockImplementation((c: unknown) => {
		writes.push(String(c));
		return true;
	});
	const { handler } = await import("./init.js");
	try {
		await handler({
			apiClient: {} as never,
			apiKey: "synthetic",
			apiHost: "https://console.neon.tech/api/v2",
			output: "table",
			contextFile,
			cwd,
			yes: true,
			linkProject: vi.fn(async () => {
				writeFileSync(
					contextFile,
					JSON.stringify({
						projectId: "prj-example",
						branch: "main",
					}),
				);
			}),
			initConfig: vi.fn(async () => {
				writeFileSync(join(cwd, "neon.ts"), "export default {};\n");
				if (mode === "deps") {
					throw new ConfigInstallFailed(
						"pnpm add @neon/config @neon/env",
						"pnpm",
						"exit code 1",
					);
				}
			}),
			envPull:
				mode === "envpull"
					? vi
							.fn()
							.mockRejectedValue(
								new Error("synthetic env pull failure"),
							)
					: vi.fn().mockResolvedValue({ status: "empty" }),
			operations: {
				installPlugins: async () => ({
					scope: "global",
					rows: [],
					failed: [],
				}),
				installSkills: async (o: { agents?: string[] }) => ({
					scope: "global",
					agents: o.agents ?? [],
					rows: [],
					failed: [],
				}),
				installMcp: async () => ({
					scope: "global",
					rows: [],
					failedAgents: [],
					url: "https://mcp.neon.tech/mcp",
					auth: "oauth",
				}),
			},
			hasLocalCredentials: () => true,
			detectInstalledAgents: async () => [],
			detectAgent: () => null,
			detectProjectAgents: () => ["cursor"],
			analytics: false,
		} as never);
	} catch {
		// The failure summary is what we capture.
	}
	const out = `$ neon init -y\n${writes
		.join("")
		.replaceAll(`${String.fromCharCode(27)}[?25h`, "")
		.trimEnd()}\n`;
	writeFileSync(process.env.CAPTURE_OUT ?? "/tmp/neon-init-capture.txt", out);
});
