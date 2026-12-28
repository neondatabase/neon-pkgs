import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
	resolve: {
		alias: {
			"@neon/verify": fileURLToPath(
				new URL("src/index.ts", import.meta.url),
			),
		},
	},
	test: {
		coverage: {
			all: true,
			include: ["src"],
			reporter: ["html", "lcov"],
		},
		globalSetup: ["test/postgres.ts"],
		include: ["test/**/*.test.ts"],
		setupFiles: ["console-fail-test/setup"],
		testTimeout: 30_000,
	},
});
