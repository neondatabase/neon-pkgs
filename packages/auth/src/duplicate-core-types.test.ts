import { execFileSync } from "node:child_process";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const installed = path.join(packageRoot, "node_modules");

const link = (target: string, at: string) => {
	mkdirSync(path.dirname(at), { recursive: true });
	symlinkSync(realpathSync(target), at, "junction");
};

/**
 * An app where `@neon/auth` and `better-auth` each resolve their own copy of
 * `@better-auth/core`, as pnpm and Yarn install it when the two packages see
 * different versions of its peer dependencies.
 */
const createAppWithTwoCores = () => {
	const app = realpathSync(
		mkdtempSync(path.join(tmpdir(), "neon-auth-types-")),
	);
	const appModules = path.join(app, "node_modules");
	const neonAuth = path.join(appModules, "@neon", "auth");
	const neonAuthModules = path.join(neonAuth, "node_modules");

	cpSync(path.join(packageRoot, "dist"), path.join(neonAuth, "dist"), {
		recursive: true,
	});
	cpSync(
		path.join(packageRoot, "package.json"),
		path.join(neonAuth, "package.json"),
	);
	for (const name of [
		"better-auth",
		"better-call",
		"@better-fetch/fetch",
		"jose",
		"zod",
	]) {
		link(path.join(installed, name), path.join(neonAuthModules, name));
	}

	for (const name of ["core", "oauth-provider"]) {
		const source = realpathSync(path.join(installed, "@better-auth", name));
		const copy = path.join(neonAuthModules, "@better-auth", name);
		cpSync(source, copy, { recursive: true });
		if (name === "core") {
			// pnpm keeps the dependencies of a package next to it.
			link(
				path.resolve(source, "../.."),
				path.join(copy, "node_modules"),
			);
		}
	}
	for (const name of ["next", "react", "vitest", "@types/node"]) {
		link(path.join(installed, name), path.join(appModules, name));
	}

	const checks = readdirSync(path.join(packageRoot, "dist-check")).filter(
		(file) => file.endsWith(".ts"),
	);
	for (const file of checks) {
		cpSync(
			path.join(packageRoot, "dist-check", file),
			path.join(app, file),
		);
	}
	writeFileSync(path.join(app, "package.json"), '{ "type": "module" }');
	writeFileSync(
		path.join(app, "tsconfig.json"),
		JSON.stringify({
			extends: path.join(packageRoot, "../../tsconfig.base.json"),
			files: checks,
		}),
	);
	return app;
};

const typeCheck = (app: string) =>
	execFileSync(
		process.execPath,
		[path.join(installed, "typescript", "bin", "tsc"), "-p", app],
		// tsc prints type errors to stdout, which a thrown error doesn't show.
		{ stdio: "inherit" },
	);

describe("@neon/auth declarations", () => {
	it("keep the client types when @better-auth/core is installed twice", () => {
		if (!existsSync(path.join(packageRoot, "dist", "index.d.ts"))) {
			throw new Error(
				"No dist. Run `pnpm --filter @neon/auth build` before this test.",
			);
		}
		const app = createAppWithTwoCores();
		try {
			expect(() => typeCheck(app)).not.toThrow();
		} finally {
			rmSync(app, { recursive: true, force: true });
		}
	}, 60_000);
});
