/*
This oracle owns the neon.ts that `neon config init` writes through
`src/config_template.ts#renderNeonConfig` and `src/config_template.ts#renderNeonConfigFromView`.
It checks the file when loaded and its branch policy on default, existing and new branches.

```ts
renderNeonConfig(["data-api"]) // → auth and dataApi enabled
renderNeonConfig(["data-api"], { dataApi: { kind: "external", providerName: "Acme" } }) // → Acme, auth off
renderNeonConfigFromView({ auth: true }, "qa\nreview") // → one branch name in a comment, auth on
renderNeonConfigFromView({}, "main") // → starter policy, seeded: false
```

A newline in a branch name ends a `//` comment. A backslash followed by `b` in a
quoted string means a backspace. In both cases the policy must still load, with the
original data and only the requested declarations.

For every service selection, the starter policy loads with exactly those services,
including Auth for a Neon Auth Data API, and a seven-day TTL only for new non-default
branches. `renderNeonConfig` documents the TTL and default provider; config_template.test.ts
specifies the handler, bucket, toggles and external provider settings.

For every branch view, the seeded policy loads with the reported services, buckets and
tuning. Functions and protection stay in comments, credentials stay out, and an empty
view yields the starter. See `renderNeonConfigFromView` and the `config init --from-branch`
tests in commands/config.test.ts. A view can report a function but not its local source.
The example in config_template.test.ts names the branch and each deployed function.
DataApiTemplateChoice specifies the provider choice, renderDataApiEntry documents the
missing-JWKS note, and config_template.format.test.ts fixes two spaces and 80 columns.

The model predicts objects, not TypeScript. The driver writes each result in a fresh
project and uses the CLI's loader so that invalid syntax and changed values both count.
The check reads notes and layout separately because evaluation discards both.
A branch name can contain a credential ID, so compare the same view with and
without credentials instead of looking for an ID in the source.

Limits: generated strings exercise the renderers' typed inputs, not which names or
provider settings the API accepts. Parent names follow the config pattern grammar.
Protection alone is omitted from the grammar: a branch with no services or tuning
calls for the starter, while the protection note is specified for a seeded file.
The exact comment wording, package installation and the handler on disk are not checked.
*/

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfigFromFile } from "@neon/config-runtime";
import {
	differs,
	type Observation,
	oracleProperty,
	pass,
} from "@tanstack/oracles";
import fc from "fast-check";
import type { NeonConfigView } from "../../src/config_format.js";
import {
	dataApiChoiceFromView,
	renderNeonConfig,
	renderNeonConfigFromView,
} from "../../src/config_template.js";
import type { NeonService } from "../../src/neon_services.js";

// Include each JavaScript line terminator separately: splitting on LF misses three.
const breaks = ["\n", "\r", "\u2028", "\u2029"] as const;
const text = fc.oneof(
	fc.string({ unit: "binary", minLength: 1, maxLength: 32 }),
	fc.constantFrom(
		"main",
		"Acme",
		'Team "A"',
		"team\\blue",
		...breaks.map((c) => `qa${c}review`),
	),
);
const wiring = {
	providerName: text,
	jwtAudience: text,
	jwksUrl: fc.constantFrom(
		"https://idp.example.com/jwks",
		"https://idp.example.com/jwks?q=team\\blue",
		'https://idp.example.com/jwks?q="test"',
	),
};
type Generated<A> = A extends fc.Arbitrary<infer H> ? H : never;

const targets = [
	{ name: "main", isDefault: true, exists: true },
	{ name: "preview", isDefault: false, exists: true },
	{ name: "preview", isDefault: false, exists: false },
];
const starterTuning = [{}, {}, { ttl: "7d" }];
const modules = fileURLToPath(new URL("../../node_modules/", import.meta.url));
type Observe = (checkpoint: string, value: unknown) => void;

// A fresh path keeps the loader's module cache out of the comparison.
const load = async (
	render: () => { source: string; seeded?: boolean },
	observe: Observe,
) => {
	const cwd = mkdtempSync(join(modules, ".config-template-"));
	try {
		const { source, seeded } = render();
		observe("source", source);
		writeFileSync(join(cwd, "neon.ts"), source);
		const { config } = await loadConfigFromFile({ cwd });
		const { branch, ...declarations } = config;
		observe("loaded", {
			seeded,
			declarations,
			tuning: branch && targets.map((target) => branch(target)),
		});
	} catch (error) {
		observe(
			"loaded",
			error instanceof Error
				? error.message.split(cwd).join("<project>")
				: String(error),
		);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
};
const at = (trace: readonly Observation[], checkpoint: string) =>
	trace.find((o) => o.checkpoint === checkpoint)?.value;

const selections: NeonService[] = [
	"auth",
	"data-api",
	"search",
	"ai-gateway",
	"functions",
	"object-storage",
	"realtime",
];
const selection = fc.record({
	services: fc.shuffledSubarray(selections),
	external: fc.option(fc.record(wiring, { requiredKeys: [] })),
});
type Selection = Generated<typeof selection>;
const STARTER = "selected services";
oracleProperty({
	id: "config-template-selected-services",
	law: {
		statement:
			"For every selection, the starter loads with exactly those services, the provider's wiring, Auth also on for a default Data API, and a seven-day TTL only on new non-default branches. The branch policy follows the declarations without a blank line.",
		authority:
			"src/config_template.ts renderNeonConfig and DataApiTemplateChoice JSDoc; src/config_template.test.ts 'renders the starter policy', 'renders every service' and 'declares an external data-api without auth'; src/commands/config.init.test.ts 'every scaffolded policy loads and resolves'.",
		limits: "Distinct selectable services in any order. Tests the declarations, not the CLI flag parser, API validation or handler creation.",
	},
	owns: ["src/config_template.ts#renderNeonConfig"],
	histories: {
		arbitrary: selection,
		fixedSeeds: [1],
		runs: 25,
		bases: 1,
		states: [
			"empty",
			"all",
			"default provider",
			"external alone",
			"external with auth",
			"escaped JWKS",
		],
		constructed: [
			{
				name: "empty",
				enters: ["empty"],
				build: (): Selection => ({ services: [], external: null }),
			},
			{
				name: "all",
				enters: ["all", "external with auth"],
				build: (): Selection => ({
					services: selections,
					external: {},
				}),
			},
			{
				name: "default",
				enters: ["default provider"],
				build: (): Selection => ({
					services: ["data-api"],
					external: null,
				}),
			},
			{
				name: "backslash",
				enters: ["external alone"],
				build: (): Selection => ({
					services: ["data-api"],
					external: { jwtAudience: "team\\blue" },
				}),
			},
			{
				name: "escaped JWKS",
				enters: ["external alone", "escaped JWKS"],
				build: (): Selection => ({
					services: ["data-api"],
					external: {
						jwksUrl: "https://idp.example.com/jwks?q=team\\blue",
					},
				}),
			},
			{
				name: "quotes",
				enters: ["external alone"],
				build: (): Selection => ({
					services: ["data-api"],
					external: {
						providerName: 'Team "A"',
						jwksUrl: "https://idp.example.com/jwks",
					},
				}),
			},
		],
	},
	reached: ({ services, external }) => [
		...(services.length === 0 ? ["empty"] : []),
		...(services.length === selections.length ? ["all"] : []),
		...(services.includes("data-api") &&
		external?.jwksUrl &&
		/["\\]/.test(external.jwksUrl)
			? ["escaped JWKS"]
			: []),
		...(services.includes("data-api")
			? [
					external === null
						? "default provider"
						: services.includes("auth")
							? "external with auth"
							: "external alone",
				]
			: []),
	],
	// Each selection contributes declarations to a set. Only the default Data API implies Auth.
	model: ({ services, external }) => {
		const fields: Record<NeonService, object> = {
			postgres: {},
			auth: { auth: true },
			"data-api":
				external === null
					? { auth: true, dataApi: true }
					: { dataApi: { authProvider: "external", ...external } },
			search: { search: true },
			realtime: { preview: { realtime: true } },
			"ai-gateway": { aiGateway: true },
			functions: {
				functions: {
					hello: { name: "Hello World", source: "./hello.ts" },
				},
			},
			"object-storage": { buckets: { uploads: { access: "private" } } },
		};
		return {
			seeded: undefined,
			declarations: Object.assign(
				{ auth: false },
				...services.map((s) => fields[s]),
			),
			tuning: starterTuning,
		};
	},
	driver: ({ services, external }, observe) =>
		load(
			() => ({
				source: renderNeonConfig(
					services,
					external === null
						? {}
						: { dataApi: { kind: "external", ...external } },
				),
			}),
			observe,
		),
	check: (_plan, trace, expected) =>
		differs("loaded", STARTER, at(trace, "loaded"), expected) ??
		differs(
			"source",
			STARTER,
			String(at(trace, "source")).includes("\n\n  // Branch policy:"),
			false,
		) ??
		pass,
	calibrations: [
		{
			name: "default Data API without Auth",
			law: STARTER,
			history: { constructed: "default" },
			corrupt: (trace) =>
				trace.map((o) =>
					o.checkpoint === "loaded"
						? {
								...o,
								value: {
									seeded: undefined,
									declarations: {
										auth: false,
										dataApi: true,
									},
									tuning: starterTuning,
								},
							}
						: o,
				),
		},
	],
});

// The view has no local paths or Gateway switch. Vary credentials independently of
// services so that a credential alone cannot trigger a seed.
const view = fc.record(
	{
		auth: fc.constant(true),
		dataApi: fc.oneof(
			fc.constant(true),
			fc.record(
				{
					authProvider: fc.constant("external" as const),
					...wiring,
				},
				{ requiredKeys: ["authProvider"] },
			),
		),
		search: fc.constant(true),
		preview: fc.record(
			{
				realtime: fc.oneof(
					fc.constant(true),
					fc.record({
						allowedOrigins: fc.subarray(
							[
								"https://app.example.com",
								"http://localhost:3000",
								"https://staging.example.com",
								"https://aaaaaaaaaaaaaa.org",
							],
							{ minLength: 1, maxLength: 3 },
						),
					}),
				),
				buckets: fc.record(
					{
						assets: fc.record({ access: fc.constant("private") }),
						"user-uploads": fc.record({
							access: fc.constant("public_read"),
						}),
					},
					{ requiredKeys: [] },
				),
				functions: fc.dictionary(
					fc.constantFrom("resize", "thumb", "1", "2nd"),
					fc.record({ name: text }),
					{ maxKeys: 2 },
				),
				credentials: fc.tuple(
					fc.record(
						{
							id: fc.constant("credshort"),
							name: fc.constant("uploads"),
							scopes: fc.tuple(fc.constant("storage:read")),
							lastUsedAt: fc.constant("2026-01-01T00:00:00Z"),
						},
						{ requiredKeys: ["id", "scopes"] },
					),
				),
			},
			{ requiredKeys: [] },
		),
		branch: fc.record(
			{
				parent: fc.constantFrom("main", "dev"),
				ttl: fc.constant("7d"),
				protected: fc.boolean(),
				postgres: fc.record({
					computeSettings: fc.record(
						{
							autoscalingLimitMinCu: fc.constant(0.25 as const),
							autoscalingLimitMaxCu: fc.constant(4 as const),
							suspendTimeout: fc.constantFrom(
								false as const,
								"5m" as const,
								300,
							),
						},
						{ requiredKeys: ["suspendTimeout"] },
					),
				}),
			},
			{ requiredKeys: [] },
		),
	},
	{ requiredKeys: [] },
);
const ambiguousLabels = ["credshort", "qa is protected on Neon"] as const;
const seed = fc.record({
	name: fc.oneof(text, fc.constantFrom(...ambiguousLabels)),
	view,
});
type Seed = Generated<typeof seed>;
// Only an external Data API may stand alone. Protection is checked alongside tuning.
const resolve = ({
	name,
	view,
}: Seed): { name: string; view: NeonConfigView } => ({
	name,
	view: {
		...view,
		...(view.dataApi === true ? { auth: true } : {}),
		...(view.branch?.protected
			? { branch: { parent: "main", ...view.branch } }
			: {}),
	},
});

const SEEDED = "branch policy";

// The generated origins are ASCII. JSON supplies the quotes and brackets;
// the formatter adds a space after each separating comma.
const originWidth = (
	realtime: true | { allowedOrigins: string[] } | undefined,
) => {
	if (!realtime || realtime === true) return 0;
	const origins = realtime.allowedOrigins;
	return (
		"      allowedOrigins: ,".length +
		JSON.stringify(origins).length +
		origins.length -
		1
	);
};

// A name in a comment can be plain text or a quoted literal. Decode the
// latter so different escape spellings can carry the same name.
const decodeName = (literal: string): unknown => {
	try {
		return JSON.parse(literal);
	} catch {
		return { invalidLiteral: literal };
	}
};

const providerChoice = (data: NeonConfigView["dataApi"]) => {
	if (!data) return undefined;
	if (data === true) return { kind: "neon" };
	const { authProvider, ...settings } = data;
	return { kind: authProvider, ...settings };
};

oracleProperty({
	id: "config-template-branch-policy",
	law: {
		statement:
			"For every branch view the seeded policy loads with the branch's services, provider choice and wiring, buckets and tuning. It names the branch and deployed functions in comments, notes protection and missing JWKS URLs, uses two spaces and wraps origins over 80 columns. Credentials are absent and a view with nothing to seed gives the starter.",
		authority:
			"src/config_template.ts renderNeonConfigFromView, DataApiTemplateChoice and renderDataApiEntry JSDoc; src/commands/config.test.ts 'config init --from-branch' load, function and protection tests; src/config_template.test.ts 'renders a branch’s live state as a policy' and 'falls back to the starter policy'; src/config_template.format.test.ts.",
		limits: "At most two buckets and two functions, three origins and one credential. ASCII pattern-compatible parents, protection alongside tuning. No claim about what the API accepts or the exact wording of comments.",
	},
	owns: ["src/config_template.ts#renderNeonConfigFromView"],
	histories: {
		arbitrary: seed,
		runs: 25,
		fixedSeeds: [1],
		bases: 1,
		states: [
			"starter",
			"functions only",
			"protected",
			"branch break",
			"function break",
			"external",
			"tuning only",
			"services only",
			"exact fit",
			"digit-leading slug",
			"label resembles metadata",
			"credential metadata",
		],
		constructed: [
			{
				name: "empty",
				enters: ["starter"],
				build: (): Seed => ({ name: "main", view: {} }),
			},
			{
				name: "functions",
				enters: ["functions only"],
				build: (): Seed => ({
					name: "main",
					view: {
						preview: { functions: { resize: { name: "Acme" } } },
					},
				}),
			},
			{
				name: "quoted slug",
				enters: ["digit-leading slug", "functions only"],
				build: (): Seed => ({
					name: "main",
					view: { preview: { functions: { "1": { name: "Acme" } } } },
				}),
			},
			...ambiguousLabels.map((name) => ({
				name: `label ${name}`,
				enters: ["label resembles metadata", "credential metadata"],
				build: (): Seed => ({
					name,
					view: {
						auth: true,
						preview: {
							credentials: [
								{
									id: "credshort",
									name: "uploads",
									scopes: ["storage:read"],
									lastUsedAt: "2026-01-01T00:00:00Z",
								},
							],
						},
					},
				}),
			})),
			{
				name: "protected",
				enters: ["protected", "tuning only"],
				build: (): Seed => ({
					name: "main",
					view: { branch: { protected: true, parent: "dev" } },
				}),
			},
			...breaks.map((c, i) => ({
				name: `branch break ${i}`,
				enters: ["branch break"],
				build: (): Seed => ({
					name: `qa${c}review`,
					view: { branch: { parent: "main" } },
				}),
			})),
			...breaks.map((c, i) => ({
				name: `function break ${i}`,
				enters: ["function break"],
				build: (): Seed => ({
					name: "main",
					view: {
						preview: {
							functions: { resize: { name: `qa${c}review` } },
						},
					},
				}),
			})),
			{
				name: "80 columns",
				enters: ["exact fit"],
				build: (): Seed => ({
					name: "main",
					view: {
						preview: {
							realtime: {
								allowedOrigins: [
									"https://app.example.com",
									"https://aaaaaaaaaaaaaa.org",
								],
							},
						},
					},
				}),
			},
			{
				name: "external",
				enters: ["external", "services only"],
				build: (): Seed => ({
					name: "main",
					view: {
						dataApi: {
							authProvider: "external",
							providerName: 'Team "A"',
						},
					},
				}),
			},
		],
	},
	resolve,
	reached: ({ name, view: v }) => [
		...(Object.keys(v).length === 0 ? ["starter"] : []),
		...(Object.keys(v.preview?.functions ?? {}).some((slug) =>
			/^\d/.test(slug),
		)
			? ["digit-leading slug"]
			: []),
		...(ambiguousLabels.some((label) => name === label)
			? ["label resembles metadata"]
			: []),
		...(v.preview?.credentials?.some((c) => c.name && c.lastUsedAt)
			? ["credential metadata"]
			: []),
		...(Object.keys(v.preview?.functions ?? {}).length &&
		!v.auth &&
		!v.dataApi &&
		!v.search &&
		!v.branch &&
		!v.preview?.buckets &&
		!v.preview?.realtime
			? ["functions only"]
			: []),
		...(v.branch?.protected ? ["protected"] : []),
		...(breaks.some((c) => name.includes(c)) ? ["branch break"] : []),
		...(Object.values(v.preview?.functions ?? {}).some((f) =>
			breaks.some((c) => f.name.includes(c)),
		)
			? ["function break"]
			: []),
		...(typeof v.dataApi === "object" ? ["external"] : []),
		...(v.branch?.parent && !v.preview && !v.auth && !v.search && !v.dataApi
			? ["tuning only"]
			: []),
		...(v.dataApi && !v.branch && !v.preview ? ["services only"] : []),
		...(originWidth(v.preview?.realtime) === 80 ? ["exact fit"] : []),
	],
	// Remove read-only state from the view. The remaining tuning applies to all three targets.
	model: ({ view, name }) => {
		const { branch, preview, ...services } = view;
		const { protected: protectedBranch, ...settings } = branch ?? {};
		const tuning = Object.keys(settings).length
			? targets.map(() => settings)
			: undefined;
		const { functions, buckets, realtime } = preview ?? {};
		const declarations = {
			...services,
			...(realtime ? { preview: { realtime } } : {}),
			...(Object.keys(buckets ?? {}).length ? { buckets } : {}),
		};
		const slugs = Object.keys(functions ?? {}).sort();
		const seeded = Boolean(
			tuning || slugs.length || Object.keys(declarations).length,
		);
		return {
			choice: providerChoice(view.dataApi),
			loaded: seeded
				? { seeded, declarations, tuning }
				: {
						seeded,
						declarations: { auth: false },
						tuning: starterTuning,
					},
			notes: {
				branch: seeded ? name : undefined,
				protected: Boolean(protectedBranch),
				slugs,
				names: slugs.map((slug) => functions?.[slug].name),
				count: slugs.length
					? `${slugs.length} deployed ${slugs.length === 1 ? "function" : "functions"}`
					: undefined,
				external: typeof view.dataApi === "object",
				jwksNote:
					typeof view.dataApi === "object" &&
					view.dataApi.jwksUrl === undefined,
				wrapped: originWidth(realtime) > 80,
				credentials: false,
			},
		};
	},
	driver: ({ name, view }, observe) =>
		load(() => {
			observe(
				"choice",
				view.dataApi && dataApiChoiceFromView(view.dataApi),
			);
			if (view.preview?.credentials) {
				const { credentials: _credentials, ...preview } = view.preview;
				observe(
					"withoutCredentials",
					renderNeonConfigFromView({ ...view, preview }, name).source,
				);
			}
			return renderNeonConfigFromView(view, name);
		}, observe),
	check: (_plan, trace, expected) => {
		const source = String(at(trace, "source"));
		const label = /^\/\/ Seeded by .*? from (.*)\.$/m.exec(source)?.[1];
		const entries = Array.from(
			source.matchAll(
				/^ {2}\/\/ {3}("?)(\w+)\1: \{ name: (.+), source: "\.\/\2\.ts" \},$/gm,
			),
		)
			.filter(([, quote, slug]) => Boolean(quote) === /^\d/.test(slug))
			.sort(([, , a], [, , b]) => a.localeCompare(b));
		const withoutCredentials = at(trace, "withoutCredentials");
		const notes = {
			branch:
				label === undefined || label === expected.notes.branch
					? label
					: decodeName(label),
			protected: source.includes(`\n// ${label} is protected on Neon.`),
			slugs: entries.map(([, , slug]) => slug),
			names: entries.map(([, , , literal]) => decodeName(literal)),
			count: /^ {2}\/\/ .* has (\d+ deployed functions?)\.$/m.exec(
				source,
			)?.[1],
			external: /^ {4}authProvider: "external",$/m.test(source),
			jwksNote: /^ {4}\/\/ .*JWKS URL.*project/m.test(source),
			wrapped: /^ {6}allowedOrigins: \[$/m.test(source),
			credentials:
				withoutCredentials !== undefined &&
				withoutCredentials !== source,
		};
		return (
			differs("choice", SEEDED, at(trace, "choice"), expected.choice) ??
			differs("loaded", SEEDED, at(trace, "loaded"), expected.loaded) ??
			differs("source", SEEDED, notes, expected.notes) ??
			pass
		);
	},
	calibrations: [
		{
			name: "deployed function missing from notes",
			law: SEEDED,
			history: { constructed: "functions" },
			corrupt: (trace) =>
				trace.map((o) =>
					o.checkpoint === "source"
						? {
								...o,
								value: String(o.value).replace(
									/^.*\bresize\b.*$/m,
									"",
								),
							}
						: o,
				),
		},
	],
});
