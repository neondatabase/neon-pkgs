import { defineConfig } from "tsdown";

export default defineConfig({
	name: "@neon/verify",
	bundle: false,
	clean: true,
	dts: true,
	entry: ["src/**/*.ts"],
	format: "esm",
	outDir: "dist",
	treeshake: true,
});
