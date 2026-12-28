import { defineConfig } from "vitest/config";

export default defineConfig({
	resolve: {
		alias: {
			"@neon/verify": new URL("src/index.ts", import.meta.url).pathname,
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
