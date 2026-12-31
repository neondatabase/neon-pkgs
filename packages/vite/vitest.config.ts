import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		coverage: {
			all: true,
			include: ["src"],
			reporter: ["html", "lcov"],
		},
		// Functions take the first free port from 8787 up. Another file would take the one that a
		// test has just closed.
		fileParallelism: false,
		include: ["test/**/*.test.ts"],
		setupFiles: ["console-fail-test/setup"],
		testTimeout: 60_000,
		typecheck: { enabled: true, include: ["test/**/*.test-d.ts"] },
	},
});
