import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		include: ["src/server/*.postgres.test.ts"],
		hookTimeout: 180_000,
		testTimeout: 10_000,
		setupFiles: ["console-fail-test/setup"],
	},
});
