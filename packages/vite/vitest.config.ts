import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		coverage: {
			all: true,
			include: ["src"],
			reporter: ["html", "lcov"],
		},
		include: ["test/**/*.test.ts"],
		setupFiles: ["console-fail-test/setup"],
		testTimeout: 60_000,
		typecheck: { enabled: true, include: ["test/**/*.test-d.ts"] },
	},
});
