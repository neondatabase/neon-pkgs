/*
This oracle owns the environment `neon dev` prepares for local Functions. It checks the
project files before neon.ts runs, then the per-function values and local routes at the
child process boundary. It owns loadDevEnvFiles, defaultDevEnvFiles, toPlannedFunction
and localFunctionPortsEnv.

```
neon dev                      // → .env.local wins over .env, the shell wins over both
                              // → each Function keeps its source, dev.port and local build settings
                              // → an unset optional declaration removes the inherited value unless marked "skip"
neon dev --env custom.env     // → only custom.env supplies values missing in the shell
                              // → error naming custom.env when it is missing
neon dev --source a.ts        // → only a is local when a.ts is its source
```

An unset declaration can have a value in the shell: `X: { value: process.env.Y,
required: false }` reads Y but removes X. Even `constructor` is a variable name.
Only a value the declaration supplied can replace the inherited value.

For every choice of project files and shell, the environment before neon.ts matches
the precedence in `dev --help`, including an empty shell value. A missing --env
file fails with its path (dev.env.test.ts). For every configured Node Function,
its plan keeps the identity, source, port, literal env and local build options
specified in functions.test.ts. For every optional
declaration, the Function gets its nonempty value, or, when unset, only keeps an
inherited value with "skip" (config README, Function env). For every set of local
Functions with distinct explicit ports, each gets the map of all served slugs to
their ports; with --source only the matching slug is local (CLI README, env pull).

The file model chooses a value per key, the declaration model uses the value and
onUndefined, and the route model reads only the selected slugs and ports. The driver
uses real files and the same plans the supervisor passes to spawn.

Limits: plain dotenv assignments isolate precedence from quoting. The declaration
law starts with keys @neon/config preserves; it drops __proto__ before planning.
The routes cover positive explicit ports, with no declaration of the runtime's own
port map. Port availability, live branch injection and watcher timing need a server.
*/

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { functionBaseUrl } from "@neon/env";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import fc from "fast-check";
import {
	loadDevEnvFiles,
	planFunctionsToUnits,
	sourceFunctionUrlOverlay,
} from "../../src/commands/dev.js";
import {
	findConfigFunctionBySource,
	resolveFunctionsFromConfig,
} from "../../src/dev/functions.js";

const optional = "optional Function env";
const keys = ["OPTIONAL", "constructor", "toString"];
// Cross both unset forms with both optional requirements and all three policies.
// required: true would make an unset value a config error before planning.
const declarations = keys.flatMap((key) =>
	[false, "default-branch"].flatMap((required) =>
		[undefined, "unset", "skip"].flatMap((onUndefined) =>
			[undefined, "", "new"].map((value) => ({
				key,
				required,
				onUndefined,
				value,
			})),
		),
	),
);

oracleProperty({
	id: "dev-optional-env",
	law: {
		statement:
			"For every optional declaration the child gets the supplied nonempty value, or the inherited value only with skip, otherwise no variable.",
		authority:
			"../config/README.md, Function env: undefined and empty count as unset; unset removes the variable and skip leaves the inherited value.",
		limits: "One declaration and an inherited value, on keys preserved by @neon/config. --source is checked at its declaration plan.",
	},
	owns: ["src/dev/functions.ts#toPlannedFunction"],
	histories: {
		enumerated: declarations,
		states: [
			"prototype name",
			"ordinary name",
			"empty",
			"missing",
			"set",
			"skip",
			"unset",
		],
	},
	reached: ({ key, value, onUndefined }) => [
		Object.prototype.hasOwnProperty.call(Object.prototype, key)
			? "prototype name"
			: "ordinary name",
		value === undefined ? "missing" : value === "" ? "empty" : "set",
		...(value ? [] : [onUndefined ?? "unset"]),
	],
	// "skip" matters only if no replacement value exists.
	model: ({ value, onUndefined }) => ({
		child: value || (onUndefined === "skip" ? "old" : null),
		sourceValue: value || null,
		sourceRemoves: !value && onUndefined !== "skip",
	}),
	driver: async ({ key, value, onUndefined, required }, observe) => {
		const cwd = mkdtempSync(join(tmpdir(), "dev-declared-"));
		const source = join(cwd, "a.ts");
		try {
			writeFileSync(source, "export default () => new Response('ok')");
			writeFileSync(
				join(cwd, "neon.ts"),
				`export default { functions: {
				a: { name: "A", source: "./a.ts", dev: { port: 8787 }, env: {
					${key}: { value: ${JSON.stringify(value)}, required: ${JSON.stringify(required)}, onUndefined: ${JSON.stringify(onUndefined)} }
				} }
			} }`,
			);
			const config = await resolveFunctionsFromConfig(cwd);
			const [unit] = await planFunctionsToUnits(
				config?.functions ?? [],
				{ [key]: "old" },
				8787,
			);
			const match = await findConfigFunctionBySource(cwd, source);
			// A missing key still reads as a function on an ordinary JS object.
			observe("env", {
				child: Object.prototype.hasOwnProperty.call(unit.childEnv, key)
					? unit.childEnv[key]
					: null,
				sourceValue:
					match?.declaredEnv &&
					Object.prototype.hasOwnProperty.call(match.declaredEnv, key)
						? match.declaredEnv[key]
						: null,
				sourceRemoves: match?.unsetEnv?.includes(key) ?? false,
			});
		} catch (error) {
			observe("error", String(error));
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	},
	check: (_plan, trace, expected) =>
		differs(
			"env",
			optional,
			trace[0].value,
			expected,
			"the child or --source plan disagrees with the declaration",
		) ?? pass,
	calibrations: [
		{
			name: "an unset declaration keeps the inherited value",
			law: optional,
			history: { enumerated: 0 },
			corrupt: (trace) =>
				trace.map((o) => ({
					...o,
					value: {
						child: "old",
						sourceValue: null,
						sourceRemoves: true,
					},
				})),
		},
	],
});

const settings = "local Function settings";
oracleProperty({
	id: "dev-function-plan",
	law: {
		statement:
			"For every configured Node Function the local plan keeps its slug, name, absolute source, explicit port, literal env and build settings.",
		authority:
			"PlannedFunction JSDoc and src/dev/functions.test.ts: resolves each function with an absolute source and its dev settings, carries per-function env through, mirrors externalPackages by name and omits the esbuild default.",
		limits: "One JS source, default or explicit port, default bundling, two external packages or bundler none. No bundle is built.",
	},
	owns: ["src/dev/functions.ts#toPlannedFunction"],
	histories: {
		enumerated: [undefined, 8765].flatMap((port) =>
			["default", "external", "none"].map((build) => ({ port, build })),
		),
		states: ["automatic", "explicit", "default", "external", "none"],
	},
	reached: ({ port, build }) => [port ? "explicit" : "automatic", build],
	// includeFiles affects the deployed archive only. Both names stay external locally.
	model: ({ port, build }) => ({
		slug: "hello",
		name: "Hello",
		source: "handler.js",
		port,
		env: { LOG_LEVEL: "info" },
		...(build === "external"
			? { externalPackages: ["sharp", "canvas"] }
			: {}),
		...(build === "none" ? { bundler: "none" } : {}),
	}),
	driver: async ({ port, build }, observe) => {
		const cwd = mkdtempSync(join(tmpdir(), "dev-plan-"));
		try {
			const hello = {
				name: "Hello",
				source: "./handler.js",
				dev: port ? { port } : undefined,
				env: { LOG_LEVEL: "info" },
				bundler: build === "none" ? "none" : undefined,
				externalPackages:
					build === "external"
						? ["sharp", { name: "canvas", includeFiles: false }]
						: undefined,
			};
			writeFileSync(
				join(cwd, "handler.js"),
				"export default () => new Response()",
			);
			writeFileSync(
				join(cwd, "neon.ts"),
				`export default ${JSON.stringify({ functions: { hello } })}`,
			);
			const plan = await resolveFunctionsFromConfig(cwd);
			const [fn] = plan?.functions ?? [];
			observe("plan", {
				slug: fn.slug,
				name: fn.name,
				source: relative(cwd, fn.source),
				port: fn.port,
				env: fn.env,
				...("externalPackages" in fn
					? { externalPackages: fn.externalPackages }
					: {}),
				...("bundler" in fn ? { bundler: fn.bundler } : {}),
			});
		} catch (error) {
			observe("error", String(error));
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	},
	check: (_plan, trace, expected) =>
		differs("plan", settings, trace[0].value, expected) ?? pass,
	calibrations: [
		{
			name: "an automatic port becomes explicit",
			law: settings,
			history: { enumerated: 0 },
			corrupt: (trace) =>
				trace.map((o) => ({
					...o,
					value:
						typeof o.value === "object"
							? { ...o.value, port: 8787 }
							: o.value,
				})),
		},
	],
});

const files = "dev file precedence";
const variable = "DEV_ORACLE";
const value = fc.constantFrom(undefined, "", "a", "b");
const layers = fc.record({
	shell: value,
	base: value,
	local: value,
	// undefined selects defaults; null requests a file that does not exist.
	custom: fc.constantFrom(undefined, null, "", "a", "b"),
	nested: fc.boolean(),
	relativeContext: fc.boolean(),
});
oracleProperty({
	id: "dev-env-files",
	law: {
		statement:
			"For every project, shell values win over --env alone or .env.local over .env; files report applied keys and a missing --env fails with its path.",
		authority:
			"dev --help and src/commands/dev.env.test.ts: loads .env then .env.local, reads defaults beside .neon but --env from cwd, fails on a missing --env file.",
		limits: "One shared key in plain assignments and a default-only key, on the host platform.",
	},
	owns: [
		"src/commands/dev.ts#loadDevEnvFiles",
		"src/env_file.ts#defaultDevEnvFiles",
	],
	histories: {
		arbitrary: layers,
		runs: 30,
		fixedSeeds: [1],
		states: ["no files", "override", "shell", "custom", "missing file"],
		constructed: [
			{
				name: "missing file",
				enters: ["missing file"],
				build: (h) => ({ ...h, custom: null, base: "a", nested: true }),
			},
			{
				name: "no files",
				enters: ["no files"],
				build: (h) => ({
					...h,
					base: undefined,
					local: undefined,
					custom: undefined,
				}),
			},
			{
				name: "override",
				enters: ["override"],
				build: (h) => ({
					...h,
					shell: undefined,
					base: "a",
					local: "b",
					custom: undefined,
					nested: true,
					relativeContext: true,
				}),
			},
			{
				name: "shell",
				enters: ["shell"],
				build: (h) => ({
					...h,
					shell: "",
					base: "a",
					local: "b",
					custom: undefined,
				}),
			},
			{
				name: "custom",
				enters: ["custom"],
				build: (h) => ({
					...h,
					shell: undefined,
					base: "a",
					local: "a",
					custom: "b",
					nested: true,
				}),
			},
		],
	},
	reached: ({ base, local, custom, shell }) => [
		...(base === undefined && local === undefined && custom === undefined
			? ["no files"]
			: []),
		...(custom === null ? ["missing file"] : []),
		...(typeof custom === "string" ? ["custom"] : []),
		...(base !== undefined &&
		local !== undefined &&
		custom === undefined &&
		shell === undefined
			? ["override"]
			: []),
		...(shell !== undefined && custom !== null ? ["shell"] : []),
	],
	// The file list still includes a file when the shell blocked its assignment.
	model: ({ shell, base, local, custom, nested }) => {
		if (custom === null) return "missing custom.env";
		const applied = shell === undefined ? [variable] : [];
		const loaded = [];
		if (custom !== undefined) {
			loaded.push({
				path: nested ? join("sub", "custom.env") : "custom.env",
				applied,
			});
		} else {
			if (base !== undefined)
				loaded.push({
					path: ".env",
					applied: [...applied, "DEV_ORACLE_ONLY"],
				});
			if (local !== undefined)
				loaded.push({ path: ".env.local", applied });
		}
		return {
			value: shell ?? custom ?? local ?? base,
			only:
				custom === undefined && base !== undefined ? "base" : undefined,
			loaded,
		};
	},
	driver: (
		{ shell, base, local, custom, nested, relativeContext },
		observe,
	) => {
		const root = mkdtempSync(join(tmpdir(), "dev-files-"));
		const cwd = nested ? join(root, "sub") : root;
		const context = join(root, ".neon");
		const previous = process.env;
		try {
			mkdirSync(cwd, { recursive: true });
			process.env = { ...previous };
			delete process.env.DEV_ORACLE_ONLY;
			delete process.env[variable];
			// A different shell key on POSIX must not block the file's assignment.
			if (process.platform !== "win32") process.env.dev_oracle = "lower";
			if (shell !== undefined) process.env[variable] = shell;
			if (base !== undefined)
				writeFileSync(
					join(root, ".env"),
					`${variable}=${base}\nDEV_ORACLE_ONLY=base\n`,
				);
			if (local !== undefined)
				writeFileSync(
					join(root, ".env.local"),
					`${variable}=${local}\n`,
				);
			if (typeof custom === "string")
				writeFileSync(
					join(cwd, "custom.env"),
					`${variable}=${custom}\n`,
				);
			const loaded = loadDevEnvFiles(
				{
					contextFile: relativeContext
						? relative(cwd, context)
						: context,
					env: custom === undefined ? undefined : "custom.env",
				},
				cwd,
			);
			observe("before neon.ts", {
				value: process.env[variable],
				only: process.env.DEV_ORACLE_ONLY,
				loaded: loaded.map(({ path, applied }) => ({
					path: relative(root, path),
					applied,
				})),
			});
		} catch (error) {
			observe(
				"error",
				String(error) ===
					`Error: Env file not found: ${join(cwd, "custom.env")}`
					? "missing custom.env"
					: String(error),
			);
		} finally {
			process.env = previous;
			rmSync(root, { recursive: true, force: true });
		}
	},
	check: (_plan, trace, expected) =>
		differs("before neon.ts", files, trace[0].value, expected) ?? pass,
	calibrations: [
		{
			name: "the base file wins over the local one",
			law: files,
			history: { constructed: "override" },
			corrupt: (trace) =>
				trace.map((o) => ({
					...o,
					value:
						typeof o.value === "object"
							? { ...o.value, value: "a" }
							: o.value,
				})),
		},
	],
});

const routes = "local routes";
// A port occurs once, so no two siblings would have to bind the same socket.
const ports = fc.uniqueArray(fc.integer({ min: 1, max: 65535 }), {
	minLength: 1,
	maxLength: 4,
});
oracleProperty({
	id: "dev-local-routes",
	law: {
		statement:
			"For every set of Functions with distinct explicit ports each child resolves every served slug to its localhost port, and --source advertises only its match.",
		authority:
			"CLI README, env pull: NEON_DEV_FUNCTION_PORTS is a JSON map of the slugs this process is serving to their ports.",
		limits: "Positive dev.port values on up to four Functions, with no user declaration of NEON_DEV_FUNCTION_PORTS. No binding or external requests.",
	},
	owns: ["src/commands/dev.ts#localFunctionPortsEnv"],
	histories: {
		arbitrary: ports,
		runs: 100,
		fixedSeeds: [1],
		states: ["single", "siblings"],
		constructed: [
			{ name: "single", enters: ["single"], build: (p) => p.slice(0, 1) },
			{ name: "siblings", enters: ["siblings"], build: () => [1, 65535] },
		],
	},
	reached: (p) => [p.length === 1 ? "single" : "siblings"],
	resolve: (p: number[]): { slug: string; port: number }[] =>
		p.map((port, i) => ({ slug: `f${i}`, port })),
	// A child must know even the siblings that come after it in neon.ts.
	model: (plan) => {
		const map = Object.fromEntries(
			plan.map(({ slug, port }) => [slug, port]),
		);
		const urls = plan.map(({ port }) => `http://localhost:${port}`);
		return plan.map(({ slug, port }) => ({
			slug,
			port: String(port),
			map,
			urls,
			source: { [slug]: port },
		}));
	},
	driver: async (plan, observe) => {
		try {
			const functions = plan.map((fn) => ({
				...fn,
				name: fn.slug,
				source: `${fn.slug}.ts`,
				env: {},
			}));
			const units = await planFunctionsToUnits(functions, {}, 8787);
			const observed = [];
			for (const [i, unit] of units.entries()) {
				const { overlay } = await sourceFunctionUrlOverlay(
					functions[i],
					undefined,
					{},
				);
				observed.push({
					slug: unit.slug,
					port: unit.childEnv.NEON_DEV_PORT,
					map: JSON.parse(
						unit.childEnv.NEON_DEV_FUNCTION_PORTS ?? "null",
					),
					urls: plan.map(({ slug }) =>
						functionBaseUrl(slug, unit.childEnv),
					),
					source: JSON.parse(overlay.NEON_DEV_FUNCTION_PORTS),
				});
			}
			observe("routes", observed);
		} catch (error) {
			observe("error", String(error));
		}
	},
	check: (_plan, trace, expected) =>
		differs("routes", routes, trace[0].value, expected) ?? pass,
	calibrations: [
		{
			name: "the last Function is absent",
			law: routes,
			history: { constructed: "siblings" },
			corrupt: (trace) =>
				trace.map((o) => ({
					...o,
					value: Array.isArray(o.value)
						? o.value.slice(0, -1)
						: o.value,
				})),
		},
	],
});
