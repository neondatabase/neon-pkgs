import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		clearMocks: true,
		mockReset: true,
		unstubEnvs: true,
		coverage: {
			all: true,
			include: ["src"],
			exclude: ["src/**/*.gen.ts", "src/**/*.test.ts"],
			reporter: ["html", "lcov"],
		},
		exclude: ["dist", "node_modules", "src/server/*.postgres.test.ts"],
		setupFiles: ["console-fail-test/setup"],
	},
});
