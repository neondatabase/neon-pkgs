import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null;

const distDir = fileURLToPath(new URL("../dist", import.meta.url));

/** Every emitted `.js` file, or a failure saying the build has to run first. */
const emittedFiles = (): string[] => {
	if (!existsSync(distDir)) {
		throw new Error(
			`No ${distDir}. This spec asserts what the built package exposes, so run ` +
				"`pnpm --filter neon build` before it (`test` and `test:ci` already do).",
		);
	}
	const walk = (dir: string): string[] =>
		readdirSync(dir).flatMap((entry) => {
			const path = join(dir, entry);
			return statSync(path).isDirectory() ? walk(path) : [path];
		});
	return walk(distDir).filter((path) => path.endsWith(".js"));
};

/** The published `exports` map, or a failure naming what is missing. */
const exportMap = (): Record<string, unknown> => {
	const manifest: unknown = JSON.parse(
		readFileSync(new URL("../package.json", import.meta.url), "utf8"),
	);
	if (!isRecord(manifest) || !isRecord(manifest.exports)) {
		throw new Error(
			"packages/cli/package.json has no `exports` object — the block asserted below " +
				"cannot exist, and every dist path is public.",
		);
	}
	return manifest.exports;
};

/**
 * `neon` publishes a `./dist/*` wildcard, so every emitted file is importable by path. That
 * is fine for the CLI's own modules and wrong for what the bundler puts in `dist/_chunks`,
 * which is where `@neon-internals/*` lands: `env-core/reuse-secrets` mints and revokes branch
 * credentials, and `cli-core/credentials` reads them off disk. Keeping those out of a published
 * package accomplishes nothing if the same function is reachable at
 * `neon/dist/_chunks/<name>-<hash>.js`.
 *
 * `_virtual` is the same judgement applied to the build tool: tsdown emits rolldown's shared
 * runtime helpers there, and how we compile is not a surface anyone should import.
 *
 * A `null` target blocks a subpath, and the more specific pattern wins over the wildcard, so
 * `./dist/commands/env.js` still resolves. Verified against Node: the blocked paths answer
 * `ERR_PACKAGE_PATH_NOT_EXPORTED`.
 */
describe("the published export map", () => {
	it("blocks the bundler's chunks, where the private internals are compiled to", () => {
		expect(exportMap()["./dist/_chunks/*"]).toBeNull();
	});

	it("still blocks the path the internals used to be copied to", () => {
		// Nothing emits `dist/_shared` any more, so this matches nothing today. It stays because
		// recreating `src/_shared` is the habit of anyone who worked here before, and the entry
		// glob is `src/**/*.ts` — the directory would compile straight back into a public subpath.
		expect(exportMap()["./dist/_shared/*"]).toBeNull();
	});

	it("blocks the bundler's runtime helpers, which are an artifact of how we compile", () => {
		expect(exportMap()["./dist/_virtual/*"]).toBeNull();
	});

	it("still exposes the dist wildcard the block is carved out of", () => {
		// Without this the block is vacuous — nothing would have been reachable anyway.
		expect(exportMap()["./dist/*"]).toBe("./dist/*");
	});
});

/**
 * The export map only decides what is *reachable*. These two check the build actually produced
 * what the map assumes, which is the half that breaks silently: widening `external` in
 * `tsdown.config.ts` leaves a bare specifier in `dist` that no consumer can resolve, and puts the
 * shared code outside `_chunks`, where nothing blocks it.
 */
describe("the built package", () => {
	it("asks the agent to verify the session and get consent before setup", () => {
		const html = readFileSync(join(distDir, "callback.html"), "utf8");
		const prompt = /<textarea\b[^>]*>([^<]*)<\/textarea>/.exec(html)?.[1];
		expect(prompt).toContain("neon me -o json");
		expect(prompt).toContain("If it fails, stop and tell me");
		expect(prompt).toContain("Don't run `neon login`");
		expect(prompt).toContain("https://neon.com/prompts/agent-setup.md");
		expect(prompt).toContain(
			'follow only the "Install Neon skills and configure MCP" section',
		);
		expect(prompt).toContain("show me the command");
		expect(prompt).toContain("global settings");
		expect(prompt).toContain("which account and projects");
		expect(prompt).toContain("write access");
		expect(prompt).toContain("Wait for my confirmation");
	});

	it("embeds the sign-in page assets so the callback server can close immediately", () => {
		const html = readFileSync(join(distDir, "callback.html"), "utf8");
		expect(html).toContain("<style>");
		expect(html).toContain("data:font/woff2;base64,");
		expect(html).toContain("data:image/svg+xml;base64,");
		expect(html).not.toMatch(/\.\/callback-assets\/|\.\/callback\.css/);
	});

	it("resolves the private internals at build time, never at runtime", () => {
		// Anchored to the start of a line, because rolldown keeps JSDoc blocks and the internals
		// document themselves with `import … from "@neon-internals/…"` examples. A comment naming
		// the specifier is not an import of it. Side-effect imports have no `from`.
		const importsInternals =
			/^\s*(?:import|export)\b[^'"`]*?from\s*["']@neon-internals\/|^\s*import\s*["']@neon-internals\/|\bimport\s*\(\s*["']@neon-internals\//m;
		const leaking = emittedFiles().filter((path) =>
			importsInternals.test(readFileSync(path, "utf8")),
		);
		expect(leaking).toEqual([]);
	});

	it("compiles the private @neon/verify in", () => {
		const importsVerify =
			/^\s*(?:import|export)\b[^'"`]*?from\s*["']@neon\/verify|\bimport\s*\(\s*["']@neon\/verify/m;
		const leaking = emittedFiles().filter((path) =>
			importsVerify.test(readFileSync(path, "utf8")),
		);
		expect(leaking).toEqual([]);
	});

	it("keeps the internals' code inside the directory the map blocks", () => {
		// A name the CLI reaches only through `@neon-internals/env-core`, so wherever it is
		// declared is where that package's code ended up. Asserting that some chunk exists would
		// pass on the unrelated `psql` and `cmd_pipeline` chunks this package already produces.
		// Matched where it is *declared*, not merely called, so the modules that import it are not
		// counted as holding it.
		const declaresIt = emittedFiles().filter((path) =>
			/\b(?:function|const|let|var|class)\s+fetchEnvReusingSecrets\b/.test(
				readFileSync(path, "utf8"),
			),
		);
		expect(declaresIt).not.toEqual([]);
		for (const path of declaresIt) {
			expect(path.slice(distDir.length)).toMatch(/^[/\\]_chunks[/\\]/);
		}
	});

	it("compiles @sentry/* in, so npm never checks the @sentry/core engines range", () => {
		const importsSentry =
			/^\s*(?:import|export)\b[^'"`]*?from\s*["']@sentry\/|^\s*import\s*["']@sentry\/|\bimport\s*\(\s*["']@sentry\//m;
		const leaking = emittedFiles().filter((path) =>
			importsSentry.test(readFileSync(path, "utf8")),
		);
		expect(leaking).toEqual([]);
	});
});

/**
 * `devDependencies` is not what inlines the internals — `external` in `tsdown.config.ts` is. What
 * `devDependencies` does is keep them out of the published manifest, and that is the half npm
 * enforces: a `dependencies` entry naming an unpublished package makes `npm install neon` fail,
 * while the code would still be bundled and the build would still look fine.
 */
describe("the published manifests", () => {
	it("ships the WebSocket transport required by direct Realtime subscriptions", () => {
		const cliManifest: unknown = JSON.parse(
			readFileSync(new URL("../package.json", import.meta.url), "utf8"),
		);
		const realtimeManifest: unknown = JSON.parse(
			readFileSync(
				new URL("../../realtime/package.json", import.meta.url),
				"utf8",
			),
		);
		if (!isRecord(cliManifest) || !isRecord(realtimeManifest))
			throw new Error("Published package manifests must be objects.");

		const dependencies = cliManifest.dependencies;
		const peerDependencies = realtimeManifest.peerDependencies;
		const wsDependency = isRecord(dependencies)
			? dependencies.ws
			: undefined;
		expect(wsDependency).toEqual(expect.any(String));
		expect(wsDependency).toBe(
			isRecord(peerDependencies) ? peerDependencies.ws : undefined,
		);
	});

	// npm installs a missing peer on its own, except with `--legacy-peer-deps`.
	it("declares every peer that its dependencies require", () => {
		const read = (path: string): Record<string, unknown> => {
			const manifest: unknown = JSON.parse(
				readFileSync(new URL(path, import.meta.url), "utf8"),
			);
			if (!isRecord(manifest))
				throw new Error(`${path} is not an object.`);
			return manifest;
		};
		const namesIn = (value: unknown) =>
			isRecord(value) ? Object.keys(value) : [];
		const declared = namesIn(read("../package.json").dependencies);
		expect(declared).not.toEqual([]);

		const missing = declared.flatMap((name) => {
			const { peerDependencies, peerDependenciesMeta: meta } = read(
				`../node_modules/${name}/package.json`,
			);
			const isOptional = (peer: string) =>
				isRecord(meta) &&
				isRecord(meta[peer]) &&
				meta[peer].optional === true;
			return namesIn(peerDependencies)
				.filter((peer) => !isOptional(peer) && !declared.includes(peer))
				.map((peer) => `${name} needs ${peer}`);
		});
		expect(missing).toEqual([]);
	});

	// Both packages that bundle the internals, checked here rather than one each, because the
	// invariant is about the internals staying unpublishable and not about either consumer.
	it.each([
		"../package.json",
		"../../env/package.json",
	])("%s never declares a private internals package as a runtime dependency", (relative) => {
		const manifest: unknown = JSON.parse(
			readFileSync(new URL(relative, import.meta.url), "utf8"),
		);
		if (!isRecord(manifest))
			throw new Error(`${relative} is not an object.`);
		for (const field of [
			"dependencies",
			"optionalDependencies",
			"peerDependencies",
		]) {
			const declared = manifest[field];
			const names = isRecord(declared) ? Object.keys(declared) : [];
			expect(
				names.filter((name) => name.startsWith("@neon-internals/")),
			).toEqual([]);
		}
	});

	it("never declares the compiled-in @sentry/core as a runtime dependency", () => {
		const manifest: unknown = JSON.parse(
			readFileSync(new URL("../package.json", import.meta.url), "utf8"),
		);
		if (!isRecord(manifest))
			throw new Error("../package.json is not an object.");
		for (const field of [
			"dependencies",
			"optionalDependencies",
			"peerDependencies",
		]) {
			const declared = manifest[field];
			expect(
				isRecord(declared) ? declared["@sentry/core"] : undefined,
			).toBe(undefined);
		}
	});

	it.each([
		"../package.json",
		"../../env/package.json",
	])("%s lists @napi-rs/keyring as optional, not required", (relative) => {
		const manifest: unknown = JSON.parse(
			readFileSync(new URL(relative, import.meta.url), "utf8"),
		);
		if (!isRecord(manifest))
			throw new Error(`${relative} is not an object.`);
		const optional = manifest.optionalDependencies;
		const required = manifest.dependencies;
		expect(
			isRecord(optional) ? optional["@napi-rs/keyring"] : undefined,
		).toEqual(expect.any(String));
		expect(
			isRecord(required) ? required["@napi-rs/keyring"] : undefined,
		).toBeUndefined();
	});
});

describe("the keyring adapter stays a runtime load", () => {
	it("does not emit a literal @napi-rs/keyring specifier", () => {
		const literal = emittedFiles().filter((path) =>
			readFileSync(path, "utf8").includes("@napi-rs/keyring"),
		);
		expect(literal).toEqual([]);
	});
});
