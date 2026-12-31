import { defineConfig } from "tsdown";

export default defineConfig({
	name: "@neon/durable-streams",
	unbundle: true,
	clean: true,
	dts: true,
	entry: ["src/**/*.ts"],
	format: "esm",
	target: "node20.19",
	outDir: "dist",
	treeshake: true,
});
