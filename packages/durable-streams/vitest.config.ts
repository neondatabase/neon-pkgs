import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		include: ["test/unit/**/*.test.ts"],
		clearMocks: true,
		mockReset: true,
		unstubEnvs: true,
		setupFiles: ["console-fail-test/setup"],
		coverage: {
			include: ["src/**"],
			reporter: ["html", "lcov"],
		},
	},
});
