import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "tsdown";
import { afterEach, describe, expect, it, vi } from "vitest";

const cliCoreDir = fileURLToPath(
	new URL("../../../internals/cli-core", import.meta.url),
);

let outDir: string | undefined;
afterEach(() => {
	if (outDir) rmSync(outDir, { recursive: true, force: true });
	outDir = undefined;
});

/**
 * This package type-checks against the declarations `cli-core` emits. rolldown-plugin-dts decides
 * in `transform` whether a module gets a `.d.ts`, from whether it is an entry at that moment. A
 * bundler that loads an entry as another entry's import before resolving the entry itself
 * transforms it as a non-entry, and `profiles.js` ships without `profiles.d.ts`.
 *
 * Other entries import `profiles.ts`, so holding its entry resolution open until it has been
 * transformed lets one of those imports win the race whenever the bundler allows it. A bundler
 * that resolves every entry before loading any module loads nothing while the hold is open, so
 * the hold ends after 100 ms. A bundler that loads during resolution starts loading within a
 * millisecond, and the hold then lasts until `profiles.ts` is transformed.
 */
describe("@neon-internals/cli-core build", () => {
	it("emits a declaration for every entry when another entry imports it first", async () => {
		outDir = mkdtempSync(join(tmpdir(), "cli-core-dts-"));
		// tsdown 0.14 hands rolldown a top-level `define`, which rolldown warns about on every build.
		vi.spyOn(console, "warn").mockImplementation(() => {});
		let held = false;
		let holding = false;
		let loadedWhileHeld = false;
		let profilesTransformed: () => void = () => {};
		const transformed = new Promise<void>((resolve) => {
			profilesTransformed = resolve;
		});
		const sleep = (ms: number) =>
			new Promise<void>((resolve) => setTimeout(resolve, ms));

		await build({
			config: join(cliCoreDir, "tsdown.config.ts"),
			cwd: cliCoreDir,
			outDir,
			logLevel: "silent",
			plugins: [
				{
					name: "hold-profiles-entry",
					async resolveId(source, _importer, options) {
						if (
							options.isEntry &&
							source.endsWith("/profiles.ts")
						) {
							held = true;
							holding = true;
							await Promise.race([transformed, sleep(100)]);
							if (loadedWhileHeld)
								await Promise.race([
									transformed,
									sleep(10_000),
								]);
							holding = false;
						}
						return null;
					},
					load() {
						if (holding) loadedWhileHeld = true;
						return null;
					},
					transform(_code, id) {
						if (id.endsWith("/src/profiles.ts"))
							profilesTransformed();
						return null;
					},
				},
			],
		});

		expect(held).toBe(true);
		const entries = readdirSync(join(cliCoreDir, "src"))
			.filter(
				(file) => file.endsWith(".ts") && !file.endsWith(".test.ts"),
			)
			.map((file) => file.replace(/\.ts$/, ".d.ts"))
			.sort();
		const declarations = readdirSync(outDir)
			.filter((file) => file.endsWith(".d.ts"))
			.sort();
		expect(declarations).toEqual(entries);
	}, 30_000);
});
