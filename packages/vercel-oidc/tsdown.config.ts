import { defineConfig } from "tsdown";
export default defineConfig({
	name: "@neon/vercel-oidc",
	bundle: false,
	clean: true,
	dts: true,
	entry: ["src/index.ts", "src/s3.ts", "src/lib/**/*.ts", "!src/**/*.test.*"],
	format: "esm",
	outDir: "dist",
	treeshake: true,
});
