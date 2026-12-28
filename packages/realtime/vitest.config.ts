import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
	resolve: {
		alias: {
			"@neon/realtime/client": fileURLToPath(
				new URL("src/client.ts", import.meta.url),
			),
			"@neon/realtime/server": fileURLToPath(
				new URL("src/server.ts", import.meta.url),
			),
		},
	},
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
