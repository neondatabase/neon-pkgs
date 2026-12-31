import { defineConfig } from "tsdown";

/**
 * Compiles in `@neon-internals/*`, which is never published. Every other package stays an import.
 */
const isExternal = (id: string): boolean =>
	!id.startsWith(".") &&
	!id.startsWith("/") &&
	!id.startsWith("\\") &&
	!id.startsWith("#") &&
	!id.startsWith("\0") &&
	!/^[a-zA-Z]:[\\/]/.test(id) &&
	!id.startsWith("@neon-internals/");

export default defineConfig({
	name: "@neon/vite",
	bundle: true,
	clean: true,
	dts: { resolve: [/^@neon-internals\//] },
	entry: {
		client: "src/client.ts",
		deploy: "src/deploy.ts",
		frontend: "src/frontend.ts",
		index: "src/index.ts",
		"function-process": "src/function-process.ts",
		"start-server": "src/start-server.ts",
	},
	external: isExternal,
	format: "esm",
	hash: false,
	outDir: "dist",
	treeshake: true,
});
