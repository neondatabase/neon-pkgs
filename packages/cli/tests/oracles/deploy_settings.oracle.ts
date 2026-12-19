/*
This oracle owns which fields `neon deploy` and `neon config apply` show before
confirmation or refusal, including partial Data API overrides. It checks
`src/utils/config_diff.ts#expandField` through `renderBranchSettingConflicts`.

```
neon deploy               // → dbMaxRows 100 → 500 when neon.ts changes only the limit
neon config apply         // → no dbSchemas line when only the branch names schemas
                          // → protected false → true when enabling protection
neon deploy -y            // → plans the declared settings when a value differs
```

A policy setting only dbMaxRows on a branch exposing ["public"] does not ask
to remove that schema. The branch reports a snapshot; neon.ts declares a patch.
For every reported snapshot and patch, the override plan sends the patch on
drift and the diff shows each changed field in order, with no remote-only keys.
The CLI README's "Confirmations" says apply "shows the settings it would
override"; "Output" specifies a sorted before→after diff. The JSDoc on
dataApiSettingsDiffer says "unset fields never count as drift".

For every full field change, expandField's contract gives one row per key on
either side, or one row for a scalar. A missing compute limit on the desired
side therefore means removal in a full diff. A null TTL reads as `(unset)`
as in config_diff.test.ts. A list of origins is one setting. The second
model starts with a single logical row and the driver packs its values into
a conflict, so it need not rediscover the keys from two objects.

The Data API model reads only the two inputs. Matching a subset of the snapshot
needs no update. Reordering a schema list changes the declared array, even
when its members stay the same. The driver takes both routes through
diffConfig on fresh copies of those inputs. The check compares the planned
settings and the text before the prompt. It allows a re-sent matching key to
be shown or omitted, since the policy sends it but its value does not change.
The boundary is an enabled Data API with reported settings. HTTP, prompts,
color, column widths and JSON serialization of the whole result are separate.
*/

import { type DataApiSettings, diffConfig } from "@neon/config";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import fc from "fast-check";
import { renderBranchSettingConflicts } from "../../src/utils/config_diff.js";

// Independent omissions on both sides distinguish unknown, untouched and new
// settings. Only the ten runtime settings participate; provider wiring is immutable.
const settings = fc.record(
	{
		dbMaxRows: fc.integer({ min: 1, max: 1000 }),
		dbSchemas: fc.shuffledSubarray(["public", "api", "archive"], {
			minLength: 1,
		}),
		dbAnonRole: fc.constantFrom("anonymous", "guest"),
		dbAggregatesEnabled: fc.boolean(),
		dbExtraSearchPath: fc.constantFrom("public", "extensions"),
		jwtRoleClaimKey: fc.constantFrom("$.role", "$.user.role"),
		jwtCacheMaxLifetime: fc.integer({ min: 0, max: 3600 }),
		openapiMode: fc.constantFrom("disabled", "ignore-privileges"),
		serverCorsAllowedOrigins: fc.constantFrom("*", "https://example.com"),
		serverTimingEnabled: fc.boolean(),
	},
	{ requiredKeys: [] },
);

type History = { current: DataApiSettings; desired: DataApiSettings };
const law = "Data API overrides";

// Compare each declared key against its snapshot value. A missing current
// value has no before text. Arrays are a single setting, including their order.
const display = (value: unknown) =>
	typeof value === "string" ? value : JSON.stringify(value);

const plainLines = (output: unknown) => {
	if (typeof output !== "string") return output;
	if (!output) return [];
	return output.split("\n").map((line) => line.trim().replace(/\s+/g, " "));
};

const model = ({ current, desired }: History) => {
	const before = new Map(Object.entries(current));
	const rows = Object.entries(desired)
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([key, value]) => {
			const from = display(before.get(key));
			const to = display(value);
			return {
				known: before.has(key),
				changed: from !== to,
				line: [`dataApi.settings.${key}`, from, "→", to]
					.filter(Boolean)
					.join(" "),
			};
		});
	const drift = rows.some((row) => row.changed);
	return { rows: drift ? rows : [], patches: drift ? [desired] : [] };
};

oracleProperty({
	id: "deploy-data-api-overrides",
	law: {
		statement:
			"For every enabled Data API with reported settings, drift plans the policy settings and the sorted confirmation diff shows every change without claiming an override for an undeclared field.",
		authority:
			"CLI README, config Confirmations and Output; @neon/config README, Data API runtime settings; dataApiSettingsDiffer JSDoc and diff.test.ts 'Data API settings drift is a conflict unless updateExisting is set'.",
		limits: "One branch, reported settings, bounded numbers, nonempty strings and schema lists. Matching fields sent alongside drift may appear. Checks the plan and plain diff before confirmation, not transport.",
	},
	owns: ["src/utils/config_diff.ts#expandField"],
	histories: {
		arbitrary: fc.record({ current: settings, desired: settings }),
		runs: 100,
		fixedSeeds: [1],
		states: [
			"remote only",
			"new setting",
			"changed setting",
			"no drift",
			"partial match",
			"schema reorder",
		],
		constructed: [
			{
				name: "limit changes without changing schemas",
				enters: ["remote only", "changed setting"],
				build: () => ({
					current: { dbMaxRows: 100, dbSchemas: ["public"] },
					desired: { dbMaxRows: 500 },
				}),
			},
			{
				name: "new flag and changed schemas",
				enters: ["new setting", "changed setting"],
				build: () => ({
					current: { dbSchemas: ["public"] },
					desired: {
						dbSchemas: ["public", "api"],
						serverTimingEnabled: false,
					},
				}),
			},
			{
				name: "matching policy",
				enters: ["no drift"],
				build: ({ desired }) => ({ current: desired, desired }),
			},
			{
				name: "matching limit on a branch with schemas",
				enters: ["no drift", "partial match"],
				build: () => ({
					current: { dbMaxRows: 500, dbSchemas: ["public"] },
					desired: { dbMaxRows: 500 },
				}),
			},
			{
				name: "schema order alone changes",
				enters: ["changed setting", "schema reorder"],
				build: () => ({
					current: { dbSchemas: ["public", "api"] },
					desired: { dbSchemas: ["api", "public"] },
				}),
			},
		],
	},
	reached: ({ current, desired }, _, expected) => [
		...(Object.keys(current).some((key) => !(key in desired))
			? [expected.rows.length ? "remote only" : "partial match"]
			: []),
		...(current.dbSchemas &&
		desired.dbSchemas &&
		display(current.dbSchemas) !== display(desired.dbSchemas) &&
		display([...current.dbSchemas].sort()) ===
			display([...desired.dbSchemas].sort())
			? ["schema reorder"]
			: []),
		...(Object.keys(desired).some((key) => !(key in current))
			? ["new setting"]
			: []),
		...(expected.rows.some((row) => row.known && row.changed)
			? ["changed setting"]
			: []),
		...(!expected.rows.length ? ["no drift"] : []),
	],
	model,
	driver: ({ current, desired }, observe) => {
		const policy = {
			authEnabled: false,
			dataApiEnabled: true,
			dataApi: {
				authProvider: "external" as const,
				jwksUrl: "https://example.com/jwks",
				settings: desired,
			},
		};
		const remote = {
			projectId: "demo",
			branch: {
				id: "br-demo",
				name: "main",
				isDefault: true,
				protected: false,
			},
			services: {
				databaseName: "neondb",
				authEnabled: false,
				dataApiEnabled: true,
				dataApiSettings: current,
			},
		};
		// Plans and conflicts retain references to the settings. An in-place
		// change must not rewrite the next call's inputs or the model's.
		const diff = (updateExisting: boolean) =>
			diffConfig(structuredClone(policy), structuredClone(remote), {
				updateExisting,
			});
		try {
			const { plan } = diff(true);
			observe(
				"patches",
				plan.map((step) =>
					step.kind === "update-data-api" ? step.settings : step.kind,
				),
			);
			const { conflicts } = diff(false);
			observe(
				"diff",
				renderBranchSettingConflicts(conflicts, { color: false }),
			);
		} catch (error) {
			observe("error", error);
		}
	},
	check: (_, trace, { rows, patches }) => {
		const lines = plainLines(trace[1]?.value);
		const expected = rows.length
			? [
					"Branch settings differ",
					"~ main",
					...rows
						.filter(
							(row) =>
								row.changed ||
								(Array.isArray(lines) &&
									lines.includes(row.line)),
						)
						.map((row) => row.line),
				]
			: [];
		return (
			differs("patches", law, trace[0]?.value, patches) ??
			differs("diff", law, lines, expected) ??
			pass
		);
	},
	calibrations: [
		{
			name: "remote-only schema reported as removed",
			law,
			history: { constructed: "limit changes without changing schemas" },
			corrupt: (trace) =>
				trace.map((entry) =>
					entry.checkpoint === "diff"
						? {
								...entry,
								value: `${entry.value}\n      dataApi.settings.dbSchemas  ["public"] → (unset)`,
							}
						: entry,
				),
		},
	],
});

const fieldLaw = "Full field changes";
const limit = "autoscalingLimitMaxCu";
const expiry = "2026-07-20T00:00:00Z";

// Each pair represents one change. Only objects need a key to address it.
const changes = [
	{ field: "protected", current: false, desired: true },
	{ field: "protected", current: true, desired: false },
	{ field: "ttl", current: null, desired: expiry },
	{ field: "ttl", current: expiry, desired: null },
	{
		field: "preview.realtime.allowedOrigins",
		current: undefined,
		desired: ["https://example.com"],
	},
	{
		field: "preview.realtime.allowedOrigins",
		current: ["https://example.com"],
		desired: [],
	},
	{ field: "computeSettings", key: limit, current: 2, desired: 4 },
	{ field: "computeSettings", key: limit, current: undefined, desired: 4 },
	{ field: "computeSettings", key: limit, current: 2, desired: undefined },
];

oracleProperty({
	id: "deploy-full-fields",
	law: {
		statement:
			"For every full field change, the confirmation diff shows one before→after row per key on either side, or one for the whole scalar or list.",
		authority:
			"CLI README, config Output; expandField JSDoc; config_diff.test.ts sorted before→after and object expansion tests.",
		limits: "One logical leaf per report: protection, nullable TTL, Realtime origins or a finite compute limit. Checks full changes at the renderer, not which conflicts the planner raises.",
	},
	owns: ["src/utils/config_diff.ts#expandField"],
	// Catch repeated type checks that leave the printed value unchanged.
	work: { ratio: 1.02 },
	histories: {
		enumerated: changes,
		states: [
			"scalar",
			"list",
			"object",
			"missing before",
			"missing after",
			"null",
		],
	},
	reached: (change) => [
		change.key
			? "object"
			: Array.isArray(change.desired)
				? "list"
				: "scalar",
		...(change.current === undefined ? ["missing before"] : []),
		...(change.desired === undefined ? ["missing after"] : []),
		...(change.current === null || change.desired === null ? ["null"] : []),
	],
	model: (change) => {
		const name = change.key
			? `${change.field}.${change.key}`
			: change.field;
		const before =
			change.current === undefined
				? ""
				: `${change.current === null ? "(unset)" : display(change.current)} `;
		const after =
			change.desired == null ? "(unset)" : display(change.desired);
		return [
			"Branch settings differ",
			"~ main",
			`${name} ${before}→ ${after}`,
		];
	},
	driver: (history, observe) => {
		const change = structuredClone(history);
		const pack = (value: unknown) =>
			change.key && value !== undefined ? { [change.key]: value } : value;
		try {
			observe(
				"diff",
				renderBranchSettingConflicts(
					[
						{
							kind: "branch",
							identifier: "main",
							reason: "override",
							field: change.field,
							current: pack(change.current),
							desired: pack(change.desired),
						},
					],
					{ color: false },
				),
			);
		} catch (error) {
			observe("error", error);
		}
	},
	check: (_, trace, expected) =>
		differs("diff", fieldLaw, plainLines(trace[0]?.value), expected) ??
		pass,
	calibrations: [
		{
			name: "false mistaken for unset",
			law: fieldLaw,
			history: { enumerated: 0 },
			corrupt: (trace) =>
				trace.map((entry) => ({
					...entry,
					value: String(entry.value).replace("false", "(unset)"),
				})),
		},
	],
});
