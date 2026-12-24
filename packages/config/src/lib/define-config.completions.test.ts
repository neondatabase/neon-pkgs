import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { beforeAll, describe, expect, test } from "vitest";

// Autocomplete regression guard for the nested `preview.functions` / `preview.buckets` slug
// objects (see `PreviewAutocomplete` in `define-config.ts`).
//
// This can't be expressed with `expectTypeOf`: the *resolved* contextual type already exposed
// the right keys before the fix — the bug lived only in the editor's completion provider,
// where a named slug property on the inferred `const Preview` literal shadowed the
// `Record<string, FunctionDef>` index signature. So we drive the real TypeScript language
// service and assert on the member completions it returns at a marked cursor position.

// The first completion loads the whole project and can exceed 5s under coverage.
const LANGUAGE_SERVICE_TIMEOUT_MS = 30_000;

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_DIR = resolve(HERE, "..", "..");
// A virtual file living in `src/lib` so its `./define-config.js` import resolves to the real
// source module under the project's module resolution.
const FIXTURE = resolve(HERE, "__completions_fixture__.ts");

let service: ts.LanguageService;
let fixtureText = "";
let fixtureVersion = 0;

beforeAll(() => {
	const configPath = ts.findConfigFile(
		PKG_DIR,
		ts.sys.fileExists,
		"tsconfig.json",
	);
	if (!configPath) throw new Error("tsconfig.json not found");
	const { config } = ts.readConfigFile(configPath, ts.sys.readFile);
	const parsedOptions = ts.parseJsonConfigFileContent(
		config,
		ts.sys,
		dirname(configPath),
	);

	const readFile = (fileName: string) =>
		fileName === FIXTURE ? fixtureText : ts.sys.readFile(fileName);
	const host: ts.LanguageServiceHost = {
		getScriptFileNames: () => [FIXTURE, ...parsedOptions.fileNames],
		getScriptVersion: (fileName) =>
			fileName === FIXTURE ? String(fixtureVersion) : "1",
		getScriptSnapshot: (fileName) => {
			const content = readFile(fileName);
			return content === undefined
				? undefined
				: ts.ScriptSnapshot.fromString(content);
		},
		getCurrentDirectory: () => PKG_DIR,
		getCompilationSettings: () => parsedOptions.options,
		getDefaultLibFileName: (o) => ts.getDefaultLibFilePath(o),
		fileExists: (f) => f === FIXTURE || ts.sys.fileExists(f),
		readFile,
		readDirectory: ts.sys.readDirectory,
		directoryExists: ts.sys.directoryExists,
		getDirectories: ts.sys.getDirectories,
	};

	service = ts.createLanguageService(host, ts.createDocumentRegistry());
	return () => service.dispose();
});

/**
 * Return the *member* completions the language service offers at the `/*|*\/` marker in
 * `source`. Filters out keyword/global-scope fallbacks so the list reflects the contextual
 * object type (an empty list means "no object members were offered" — the bug we guard).
 */
function memberCompletionEntriesAt(source: string): ts.CompletionEntry[] {
	const marker = "/*|*/";
	const position = source.indexOf(marker);
	if (position < 0) throw new Error("missing /*|*/ marker in fixture source");
	fixtureText = source.replace(marker, "");
	fixtureVersion += 1;

	const info = service.getCompletionsAtPosition(FIXTURE, position, {
		includeCompletionsForModuleExports: false,
		triggerKind: ts.CompletionTriggerKind.Invoked,
	});
	// `isGlobalCompletion` is true when TS found no object contextual type and fell back to
	// in-scope identifiers; treat that as "no member completions" so the bug can't hide behind
	// thousands of global names that happen to include a matching word.
	if (!info || info.isGlobalCompletion) return [];
	return info.entries.filter(
		(e) => e.kind !== "keyword" && e.kind !== "warning",
	);
}

function memberCompletionsAt(source: string): string[] {
	return memberCompletionEntriesAt(source).map((e) => e.name);
}

test(
	"Auth offers settings, provider credentials and keyed plugins",
	() => {
		const configSources = new Set<ts.SourceFile>();
		const complete = (auth: string) => {
			const names = memberCompletionsAt(`
import { defineConfig } from "./define-config.js";
export default defineConfig({ auth: ${auth} });
`);
			const source = service
				.getProgram()
				?.getSourceFile(resolve(HERE, "define-config.ts"));
			if (!source)
				throw new Error("define-config.ts missing from program");
			configSources.add(source);
			return names;
		};
		expect(complete("{ /*|*/ }")).toEqual(
			expect.arrayContaining([
				"appName",
				"trustedOrigins",
				"emailAndPassword",
				"emailVerification",
				"socialProviders",
				"plugins",
			]),
		);
		expect(complete("{ socialProviders: { apple: { /*|*/ } } }")).toEqual(
			expect.arrayContaining([
				"enabled",
				"teamId",
				"keyId",
				"clientSecret",
			]),
		);
		expect(complete("{ plugins: { /*|*/ } }")).toEqual(
			expect.arrayContaining([
				"emailOTP",
				"magicLink",
				"phoneNumber",
				"organization",
				"oauthProvider",
				"mcp",
				"cimd",
			]),
		);
		expect(complete("{ plugins: { mcp: { /*|*/ } } }")).toEqual(
			expect.arrayContaining([
				"resource",
				"resources",
				"allowDynamicClientRegistration",
			]),
		);
		// Rebuilding the project for each cursor can exhaust the test timeout.
		expect(configSources.size).toBe(1);
	},
	LANGUAGE_SERVICE_TIMEOUT_MS,
);

describe("preview slug-object autocomplete (language service)", () => {
	test(
		"an empty function slug object offers every FunctionDef member",
		() => {
			const completions = memberCompletionsAt(`
import { defineConfig } from "./define-config.js";
export default defineConfig({
	preview: { functions: { hello: { /*|*/ } } },
});
`);
			expect(completions).toEqual(
				expect.arrayContaining(["name", "source", "env", "dev"]),
			);
		},
		LANGUAGE_SERVICE_TIMEOUT_MS,
	);

	test(
		"a partial function slug object still offers the remaining members",
		() => {
			const completions = memberCompletionsAt(`
import { defineConfig } from "./define-config.js";
export default defineConfig({
	preview: {
		functions: {
			hello: { name: "Hello", source: "./hello.ts", /*|*/ },
		},
	},
});
`);
			expect(completions).toEqual(expect.arrayContaining(["env", "dev"]));
			// name/source are already present, so they are (correctly) not re-offered.
			expect(completions).not.toContain("name");
		},
		LANGUAGE_SERVICE_TIMEOUT_MS,
	);

	test(
		"a bucket slug object offers the BucketDef members",
		() => {
			const completions = memberCompletionsAt(`
import { defineConfig } from "./define-config.js";
export default defineConfig({
	preview: { buckets: { uploads: { /*|*/ } } },
});
`);
			expect(completions).toContain("access");
		},
		LANGUAGE_SERVICE_TIMEOUT_MS,
	);

	test(
		"the top-level preview object still offers its members",
		() => {
			const completions = memberCompletionsAt(`
import { defineConfig } from "./define-config.js";
export default defineConfig({
	preview: { /*|*/ },
});
`);
			expect(completions).toEqual(
				expect.arrayContaining([
					"aiGateway",
					"functions",
					"buckets",
					"realtime",
				]),
			);
		},
		LANGUAGE_SERVICE_TIMEOUT_MS,
	);

	test(
		"a top-level function slug object offers every FunctionDef member",
		() => {
			const completions = memberCompletionsAt(`
import { defineConfig } from "./define-config.js";
export default defineConfig({
	functions: { hello: { /*|*/ } },
});
`);
			expect(completions).toEqual(
				expect.arrayContaining(["name", "source", "env", "dev"]),
			);
		},
		LANGUAGE_SERVICE_TIMEOUT_MS,
	);

	test(
		"a function slug object offers the runtime and both runtimes' options",
		() => {
			const completions = memberCompletionsAt(`
import { defineConfig } from "./define-config.js";
export default defineConfig({
	functions: { api: { name: "API", source: "./api", /*|*/ } },
});
`);
			expect(completions).toEqual(
				expect.arrayContaining([
					"runtime",
					"entrypoint",
					"build",
					"bundler",
					"externalPackages",
				]),
			);
		},
		LANGUAGE_SERVICE_TIMEOUT_MS,
	);

	test(
		"a python314 function offers its own options",
		() => {
			const completions = memberCompletionsAt(`
import { defineConfig } from "./define-config.js";
export default defineConfig({
	functions: { api: { name: "API", source: "./api", runtime: "python314", /*|*/ } },
});
`);
			expect(completions).toEqual(
				expect.arrayContaining(["entrypoint", "build", "env"]),
			);
		},
		LANGUAGE_SERVICE_TIMEOUT_MS,
	);

	test(
		"the defineConfig preview key is not marked deprecated",
		() => {
			const preview = memberCompletionEntriesAt(`
import { defineConfig } from "./define-config.js";
export default defineConfig({
	/*|*/
});
`).find((entry) => entry.name === "preview");
			expect(preview).toBeDefined();
			expect(preview?.kindModifiers?.split(",") ?? []).not.toContain(
				"deprecated",
			);
		},
		LANGUAGE_SERVICE_TIMEOUT_MS,
	);
});
