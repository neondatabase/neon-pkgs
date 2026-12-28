import { defineConfig } from "vitest/config";

export default defineConfig({
	resolve: {
		alias: {
			"@neon/realtime-tanstack": new URL("src/index.ts", import.meta.url)
				.pathname,
		},
	},
	test: {
		clearMocks: true,
		mockReset: true,
		unstubEnvs: true,
		coverage: {
			all: true,
			include: ["src"],
			exclude: ["src/**/*.test.ts"],
			reporter: ["html", "lcov"],
		},
		exclude: ["dist", "node_modules"],
		setupFiles: ["console-fail-test/setup"],
	},
});
