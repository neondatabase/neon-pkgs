/*
This oracle owns what `neon functions new` does with the `neon.ts` a template ships next to a
function module: it reads that file as data, refuses what a template may not declare, and merges
what the selected functions need into the project's `neon.ts`. It owns
`src/functions/template_config.ts#parseTemplateConfig`, `src/functions/scaffold.ts#templateConfigEdits`,
`src/functions/scaffold.ts#planConfigRegistration`, and `src/functions/scaffold.ts#describeEdit`.

```ts
scaffoldFromTemplate({ template, operations }) // → each service the project or a selected function turns on is on, and no other changes
scaffoldFromTemplate({ template, operations }) // → the project's buckets and triggers kept; new ones added, bound to the scaffolded slug
scaffoldFromTemplate({ template, operations }).nextSteps // → names exactly what neon.ts kept, or with addToConfig: false, every ask
scaffoldFromTemplate({ template }) // → throws "Invalid registry file functions/x.neon.ts: line N …" when line N is not a literal
scaffoldFromTemplate({ template, operations }) // → throws naming a file when two selected functions disagree, and writes nothing
scaffoldFromTemplate({ template }) // → throws naming the file and the key when its neon.ts sets what a template can't
```

Why does a project that sets `aiGateway: false` end with `aiGateway: true`, while one that sets
`auth: true` keeps it when the template says `auth: false`? Because a template's `neon.ts` only
asks for what its function needs: a service it asks for is turned on, and a `false` asks for
nothing. And why is `cleanup` in a router template's `neon.ts` not bound to the function the file
names? Because the scaffold writes one router function, so every trigger binds to its slug and
posts to the operation's route.

Three parts make the behavior necessary. The project is the `neon.ts` the user already has. The
asks are the services, buckets, and triggers in the `neon.ts` of each selected module; a module
that is not selected asks nothing. The binding is the slug and path a trigger gets: the module's
own slug and its `functionPath`, or, in a router template, the router's slug and the route.

The laws:

- What the project gets: for every project and every template whose selected modules ship literal
  `neon.ts` files, the loaded `neon.ts` turns on each service the project or an ask turns on and
  leaves the others as the project set them, keeps every bucket and trigger the project declared,
  and adds each asked bucket and trigger whose name is new, with its binding. The README's
  `functions new` section: a service any of them turns on "is turned on, including one set to
  `false`"; "Buckets and triggers are added by name, and one that `neon.ts` already declares is
  kept as it is"; "Each trigger is bound to the function its module is scaffolded as; in a `router`
  template it posts to the operation's route". When `neon.ts` already declares a slug the scaffold
  writes and `--force` is not passed, it fails naming that slug and writes nothing: "a slug
  `neon.ts` already declares needs `--slug`, `--force`, or `--no-add-to-config`".
- Reported in Next: for the same histories, the `Next:` steps name exactly the asked buckets and
  triggers the project already declared. With `--no-add-to-config`, `neon.ts` is left alone and
  they name every ask to declare by hand instead. README: one already declared is "named under
  `Next:`"; "With `--no-add-to-config`, `Next:` lists what to declare by hand."
- Literal values only: for every such template where one value in a selected module's `neon.ts` is
  not a literal (object, string, number, `true`, `false`), or one property is not `key: value`,
  at the top level or in the functions entry, `neon functions new` fails naming that file, the line
  of that value or property, and what it read or the rule it broke, and the project is unchanged. README: "The file is read as data and never run, so it can only hold
  literal values"; `template_config.ts`: "scanned for literal values and never run".
- Conflicts refused: for every template where two selected modules declare one bucket with
  different access or one trigger name, or a router module's trigger sets `functionPath`, `neon
  functions new` fails naming one of those files, and the project is unchanged. neon-pkgs#1417:
  "Template errors: refused before anything is written".
- Only what a template may declare: for every template whose selected module's `neon.ts` sets a key
  outside `auth`, `dataApi`, `aiGateway`, `preview.realtime`, `functions`, `buckets`, and
  `triggers`, sets a service to anything but `true` or `false`, declares other than one function,
  makes a reference `defineConfig` refuses, nests objects 16 or more levels below the config
  object, or has no single config object, `neon functions new` fails naming that file and what it
  refused. neon-pkgs#1417: "Anything else, such as branch or postgres, is refused with the file
  name"; "objects nest at most 16 deep".

The model reads only the plan: the project's settings and each module's asks, with the layout and
selection. It predicts the services, buckets, and triggers the loaded `neon.ts` holds, the kept
names, and for a refusal the file and line. The histories render each template `neon.ts` in
varied but legal syntax: either quote, quoted or bare keys, comments that hold braces and quotes,
trailing commas or none, and strings holding `//`, `/*`, and the other quote. The driver writes the
template into a registry directory and the project under `node_modules` (so its `neon.ts` resolves
`@neon/config`), runs `scaffoldFromTemplate`, and records the loaded config (`loadConfigFromFile`),
what its `Next:` steps name, a thrown message, and the project's files before and after.

Limits: bucket access is compared with an unset access read as `private`, the value `defineConfig`
gives it, so whether the CLI writes `{}` or `{ access: "private" }` is not checked. Strings never
need an escape: the reader refuses a backslash or its own quote inside a string, so the histories
pick the other quote. An unselected module's `neon.ts` is always valid: whether a broken one
blocks a selection that does not use it is not checked. `dataApi` with an external auth provider,
`preview` settings other than `realtime`, and triggers other than `schedule` and
`storage_object_created` are not generated. The CLI's `changes` lines, and whether the file is
rewritten when nothing changed, are not checked.
*/

import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfigFromFile } from "@neon/config-runtime";
import {
	differs,
	type Observation,
	oracleProperty,
	pass,
	type Verdict,
	violation,
} from "@tanstack/oracles";
import fc from "fast-check";
import { scaffoldFromTemplate } from "../../src/commands/functions_new.js";
import { openRegistry } from "../../src/functions/source.js";

// Histories

const SERVICES = ["auth", "dataApi", "aiGateway", "realtime"] as const;
type Service = (typeof SERVICES)[number];
/** A service as a `neon.ts` sets it; null when it is not declared. */
type Toggle = boolean | null;
type Services = Record<Service, Toggle>;

const BUCKETS = ["uploads", "images", "drops"] as const;
type BucketName = (typeof BUCKETS)[number];
type Access = "private" | "public_read" | null;

/** One trigger a module asks for. A storage trigger's bucket is added to the module's asks. */
type TriggerAsk = {
	name: string;
	kind: "schedule" | "storage";
	cron: string;
	bucket: BucketName;
	functionPath: string | null;
	prefix: string | null;
};

type ModuleHistory = {
	ships: boolean;
	selected: boolean;
	services: Services;
	buckets: BucketName[];
	triggers: TriggerAsk[];
};

type Project = {
	/** Whether the project has a neon.ts before the scaffold. */
	exists: boolean;
	/** Whether its neon.ts already declares the slug the first selected module is scaffolded as. */
	declares: boolean;
	services: Services;
	buckets: { name: BucketName; access: Access }[];
	triggers: { name: string; cron: string }[];
};

type Style = {
	quote: '"' | "'";
	quoteKeys: boolean;
	comments: boolean;
	trailingCommas: boolean;
};

type Layout = "none" | "separate" | "router";

type History = {
	layout: Layout;
	count: number;
	modules: [ModuleHistory, ModuleHistory, ModuleHistory];
	/** One access per bucket name, so modules that share a bucket agree on it. */
	access: Record<BucketName, Access>;
	project: Project;
	style: Style;
	addToConfig: boolean;
	/** `--force`: keep a function neon.ts already declares instead of refusing. */
	force: boolean;
};

const OPERATIONS = ["alpha", "beta", "gamma"] as const;
/**
 * Each module draws trigger names from its own pool, so two selected modules never declare one
 * name; the project's pool overlaps every module's, so kept triggers occur.
 */
const TRIGGER_POOLS = [
	["tick", "cleanup"],
	["describe", "digest"],
	["sweep", "sync"],
] as const;
const PROJECT_TRIGGERS = ["tick", "describe", "sweep", "nightly"] as const;
const CRONS = ["* * * * *", "0 * * * *", "*/5 * * * *"] as const;
const PATHS = [null, "/", "/tick", "/run/now"] as const;
/** Strings that hold what a scanner can mistake for syntax: comments, the other quote. */
const PREFIXES = [
	null,
	"images/",
	"a//b/",
	"x/*y/",
	"it's/",
	'say "hi"/',
] as const;

const toggle = fc.constantFrom<Toggle>(null, false, true);
const services = fc.record({
	auth: toggle,
	dataApi: toggle,
	aiGateway: toggle,
	realtime: toggle,
});
const access = fc.constantFrom<Access>(null, "private", "public_read");

const triggerAsk = (pool: readonly string[]) =>
	fc.record({
		name: fc.constantFrom(...pool),
		kind: fc.constantFrom<"schedule" | "storage">("schedule", "storage"),
		cron: fc.constantFrom(...CRONS),
		bucket: fc.constantFrom(...BUCKETS),
		functionPath: fc.constantFrom(...PATHS),
		prefix: fc.constantFrom(...PREFIXES),
	});

const moduleHistory = (index: number) =>
	fc.record({
		ships: fc.boolean(),
		selected: fc.boolean(),
		services,
		buckets: fc.uniqueArray(fc.constantFrom(...BUCKETS), { maxLength: 2 }),
		triggers: fc.uniqueArray(triggerAsk(TRIGGER_POOLS[index] ?? []), {
			maxLength: 2,
			selector: (t) => t.name,
		}),
	});

const project = fc.record({
	exists: fc.boolean(),
	declares: fc.boolean(),
	services,
	buckets: fc.uniqueArray(
		fc.record({ name: fc.constantFrom(...BUCKETS), access }),
		{ maxLength: 2, selector: (b) => b.name },
	),
	triggers: fc.uniqueArray(
		fc.record({
			name: fc.constantFrom(...PROJECT_TRIGGERS),
			cron: fc.constantFrom(...CRONS),
		}),
		{ maxLength: 2, selector: (t) => t.name },
	),
});

const style = fc.record({
	quote: fc.constantFrom<'"' | "'">('"', "'"),
	quoteKeys: fc.boolean(),
	comments: fc.boolean(),
	trailingCommas: fc.boolean(),
});

const history: fc.Arbitrary<History> = fc.record({
	layout: fc.constantFrom<Layout>("none", "separate", "router"),
	count: fc.integer({ min: 1, max: 3 }),
	modules: fc.tuple(moduleHistory(0), moduleHistory(1), moduleHistory(2)),
	access: fc.record({ uploads: access, images: access, drops: access }),
	project,
	style,
	addToConfig: fc.boolean(),
	force: fc.boolean(),
});

// Plan: the history made legal and concrete.

type BucketAsk = { name: BucketName; access: Access };

/** A module as the scaffold sees it: its id, slug, route, and what its `neon.ts` asks. */
type Module = {
	id: string;
	slug: string;
	route: string | null;
	ships: boolean;
	selected: boolean;
	services: Services;
	buckets: BucketAsk[];
	triggers: TriggerAsk[];
};

type Plan = {
	layout: Layout;
	modules: Module[];
	project: Project;
	/** The slug the project's neon.ts already declares, if any. */
	declared: string | null;
	style: Style;
	addToConfig: boolean;
	force: boolean;
};

const ROUTER_SLUG = "probe";

/**
 * Legality: a template without operations has one module; a selection names at least one module;
 * `dataApi` needs `auth` in any `neon.ts` (`defineConfig` refuses it alone); a storage trigger's
 * bucket is declared next to it; a router module's trigger has no `functionPath`; a project
 * without a `neon.ts` declares nothing.
 */
const resolve = (h: History): Plan => {
	const count = h.layout === "none" ? 1 : h.count;
	const anySelected = h.modules.slice(0, count).some((m) => m.selected);
	const modules = h.modules.slice(0, count).map((m, index): Module => {
		const id =
			h.layout === "none" ? "index" : (OPERATIONS[index] ?? "alpha");
		const names = [
			...new Set([
				...m.buckets,
				...m.triggers
					.filter((t) => t.kind === "storage")
					.map((t) => t.bucket),
			]),
		];
		return {
			id,
			slug: h.layout === "separate" ? id : ROUTER_SLUG,
			route: h.layout === "router" ? `/${id}` : null,
			ships: m.ships,
			selected:
				h.layout === "none" ||
				m.selected ||
				(!anySelected && index === 0),
			services: legalServices(m.services),
			buckets: names.map((name) => ({ name, access: h.access[name] })),
			triggers: m.triggers.map((t) =>
				h.layout === "router" ? { ...t, functionPath: null } : t,
			),
		};
	});
	const project: Project = h.project.exists
		? { ...h.project, services: legalServices(h.project.services) }
		: {
				exists: false,
				declares: false,
				services: QUIET,
				buckets: [],
				triggers: [],
			};
	const first = modules.find((m) => m.selected);
	return {
		layout: h.layout,
		modules,
		project,
		declared: project.declares && first ? first.slug : null,
		style: h.style,
		addToConfig: h.addToConfig,
		force: h.force,
	};
};

const legalServices = (s: Services): Services =>
	s.dataApi === true ? { ...s, auth: true } : s;

const QUIET: Services = {
	auth: null,
	dataApi: null,
	aiGateway: null,
	realtime: null,
};

// Rendering: test code that both the model and the driver read, so line numbers are exact.

const isIdentifier = (key: string) => /^[A-Za-z_$][\w$]*$/.test(key);

/** A string literal in the plan's quote, or the other one when the string holds it. */
const str = (value: string, style: Style): string => {
	const quote = value.includes(style.quote)
		? style.quote === '"'
			? "'"
			: '"'
		: style.quote;
	return `${quote}${value}${quote}`;
};

const key = (name: string, style: Style): string =>
	style.quoteKeys || !isIdentifier(name) ? str(name, style) : name;

/** Lines of a template module's `neon.ts`, and where each part lands. */
type Rendered = { lines: string[]; nameLine: number; propertyLine: number };

/** An injected break of the literal rule, in the module's `functions` entry. */
type Injection =
	| { kind: "value"; text: string }
	| { kind: "property"; text: string }
	| { kind: "repeated" };

const renderModuleConfig = (
	module: Module,
	style: Style,
	injection?: Injection,
): Rendered => {
	const lines: string[] = [];
	const comma = (last: boolean) => (last && !style.trailingCommas ? "" : ",");
	const note = (indent: string) => {
		if (style.comments)
			lines.push(`${indent}// a note with } , and ${style.quote}`);
	};
	lines.push(`import { defineConfig } from "@neon/config/v1";`, "");
	if (style.comments) lines.push(`/* this file: { "asks" } ' */`);
	lines.push("export default defineConfig({");
	const top: (() => void)[] = [];
	for (const service of ["auth", "dataApi", "aiGateway"] as const) {
		const value = module.services[service];
		if (value !== null)
			top.push(() => lines.push(`\t${key(service, style)}: ${value}`));
	}
	if (module.services.realtime !== null) {
		const value = module.services.realtime;
		top.push(() => {
			lines.push(`\t${key("preview", style)}: {`);
			lines.push(`\t\t${key("realtime", style)}: ${value}${comma(true)}`);
			lines.push("\t}");
		});
	}
	let nameLine = -1;
	let propertyLine = -1;
	top.push(() => {
		lines.push(`\t${key("functions", style)}: {`);
		lines.push(`\t\t${key(module.id, style)}: {`);
		nameLine = lines.length + 1;
		const name =
			injection?.kind === "value"
				? injection.text
				: str(`Module ${module.id}`, style);
		lines.push(`\t\t\t${key("name", style)}: ${name},`);
		note("\t\t\t");
		if (injection?.kind === "property") {
			propertyLine = lines.length + 1;
			lines.push(`\t\t\t${injection.text},`);
		}
		if (injection?.kind === "repeated") {
			propertyLine = lines.length + 1;
			lines.push(`\t\t\t${key("name", style)}: ${str("again", style)},`);
		}
		lines.push(
			`\t\t\t${key("source", style)}: ${str(`./${module.id}.ts`, style)}${comma(true)}`,
		);
		lines.push(`\t\t}${comma(true)}`);
		lines.push("\t}");
	});
	if (module.buckets.length > 0) {
		top.push(() => {
			lines.push(`\t${key("buckets", style)}: {`);
			module.buckets.forEach((bucket, i) => {
				const body =
					bucket.access === null
						? "{}"
						: `{ access: ${str(bucket.access, style)} }`;
				lines.push(
					`\t\t${key(bucket.name, style)}: ${body}${comma(i === module.buckets.length - 1)}`,
				);
				note("\t\t");
			});
			lines.push("\t}");
		});
	}
	if (module.triggers.length > 0) {
		top.push(() => {
			lines.push(`\t${key("triggers", style)}: {`);
			module.triggers.forEach((trigger, i) => {
				const fields: [string, string][] =
					trigger.kind === "schedule"
						? [
								["type", str("schedule", style)],
								["function", str(module.id, style)],
								["cron", str(trigger.cron, style)],
							]
						: [
								["type", str("storage_object_created", style)],
								["function", str(module.id, style)],
								["bucket", str(trigger.bucket, style)],
								...(trigger.prefix === null
									? []
									: [
											[
												"prefix",
												str(trigger.prefix, style),
											] satisfies [string, string],
										]),
							];
				if (trigger.functionPath !== null) {
					fields.push([
						"functionPath",
						str(trigger.functionPath, style),
					]);
				}
				lines.push(`\t\t${key(trigger.name, style)}: {`);
				fields.forEach(([k, v], j) => {
					lines.push(
						`\t\t\t${key(k, style)}: ${v}${comma(j === fields.length - 1)}`,
					);
				});
				lines.push(`\t\t}${comma(i === module.triggers.length - 1)}`);
			});
			lines.push("\t}");
		});
	}
	top.forEach((render, i) => {
		render();
		const last = lines.length - 1;
		lines[last] = `${lines[last]}${comma(i === top.length - 1)}`;
		if (i < top.length - 1) note("\t");
	});
	lines.push("});", "");
	return { lines, nameLine, propertyLine };
};

const renderProject = (p: Project, declared: string | null): string => {
	const lines = [
		`import { defineConfig } from "@neon/config/v1";`,
		"",
		"export default defineConfig({",
	];
	for (const service of ["auth", "dataApi", "aiGateway"] as const) {
		if (p.services[service] !== null)
			lines.push(`\t${service}: ${p.services[service]},`);
	}
	if (p.services.realtime !== null)
		lines.push(`\tpreview: { realtime: ${p.services.realtime} },`);
	lines.push(
		`\tfunctions: {`,
		`\t\tapp: { name: "App", source: "./app.ts" },`,
	);
	if (declared !== null)
		lines.push(`\t\t${declared}: { name: "Mine", source: "./app.ts" },`);
	lines.push(`\t},`);
	if (p.buckets.length > 0) {
		lines.push("\tbuckets: {");
		for (const b of p.buckets) {
			lines.push(
				`\t\t${b.name}: ${b.access === null ? "{}" : `{ access: "${b.access}" }`},`,
			);
		}
		lines.push("\t},");
	}
	if (p.triggers.length > 0) {
		lines.push("\ttriggers: {");
		for (const t of p.triggers) {
			lines.push(
				`\t\t${t.name}: { type: "schedule", function: "app", cron: "${t.cron}" },`,
			);
		}
		lines.push("\t},");
	}
	lines.push("});", "");
	return lines.join("\n");
};

const TEMPLATE_ID = "probe";

const templateJson = (plan: Plan) => ({
	id: TEMPLATE_ID,
	title: "Probe",
	description: "A generated template.",
	layout: plan.layout === "separate" ? "separate" : "router",
	...(plan.layout === "none"
		? {}
		: {
				operations: plan.modules.map((m) => ({
					id: m.id,
					title: `Module ${m.id}`,
					description: `Module ${m.id}.`,
					source: `functions/${m.id}.ts`,
					...(plan.layout === "separate" ? { slug: m.slug } : {}),
					...(m.route === null ? {} : { route: m.route }),
					recommended: true,
				})),
			}),
});

const moduleFile = (m: Module) => `functions/${m.id}.neon.ts`;

// Model

type Bucket = { access: "private" | "public_read" };
type Trigger = Record<string, string>;

/** The loaded `neon.ts`, or null when the project has none. */
type Loaded = {
	services: Record<Service, boolean | null>;
	buckets: Record<string, Bucket>;
	triggers: Record<string, Trigger>;
	/** Declared function slugs, and the source of the one the project already declared. */
	functions: { slugs: string[]; declared: string | null };
};

type Merged =
	| {
			/** neon.ts already declares a slug the scaffold writes, and --force was not passed. */
			refused: string;
	  }
	| {
			refused: null;
			loaded: Loaded | null;
			/** What the Next: steps name: kept items, and items to declare by hand. */
			next: { kept: string[]; declare: string[] };
	  };

const asking = (plan: Plan) =>
	plan.modules.filter((m) => m.selected && m.ships);

/** Whether a selected module asks for the service; `dataApi` asks for `auth` too (`legalServices`). */
const asked = (plan: Plan, s: Service) =>
	asking(plan).some((m) => m.services[s] === true);

/** Every ask, as the CLI names it: `aiGateway: true`, `buckets.uploads`, `triggers.tick`. */
const askNames = (plan: Plan): string[] => {
	const asks = asking(plan);
	return [
		...(asked(plan, "auth") ? ["auth: true"] : []),
		...(asked(plan, "dataApi") ? ["dataApi: true"] : []),
		...(asked(plan, "aiGateway") ? ["aiGateway: true"] : []),
		...(asked(plan, "realtime") ? ["preview.realtime: true"] : []),
		...new Set(
			asks.flatMap((m) => m.buckets.map((b) => `buckets.${b.name}`)),
		),
		...asks.flatMap((m) => m.triggers.map((t) => `triggers.${t.name}`)),
	].sort();
};

// The neon.ts the CLI creates when the project has none sets `auth: false` and nothing else
// (neondatabase/neon-pkgs#1417: "the starter neon.ts writes auth: false as a placeholder").
const STARTER: Services = { ...QUIET, auth: false };

const projectLoaded = (plan: Plan): Loaded => ({
	services: plan.project.exists ? plan.project.services : STARTER,
	buckets: Object.fromEntries(
		plan.project.buckets.map((b) => [
			b.name,
			{ access: b.access ?? "private" },
		]),
	),
	triggers: Object.fromEntries(
		plan.project.triggers.map((t) => [
			t.name,
			{ type: "schedule", function: "app", cron: t.cron },
		]),
	),
	functions: {
		slugs: [
			...(plan.project.exists ? ["app"] : []),
			...(plan.declared ? [plan.declared] : []),
		].sort(),
		declared: plan.declared === null ? null : "./app.ts",
	},
});

/** Key order is free in a `neon.ts`, so both sides compare sorted. */
const normalized = (loaded: Loaded | null) =>
	loaded === null
		? null
		: {
				...loaded,
				buckets: sorted(loaded.buckets),
				triggers: sorted(
					Object.fromEntries(
						Object.entries(loaded.triggers).map(([k, v]) => [
							k,
							sorted(v),
						]),
					),
				),
			};

/** What the project has after the scaffold, and what the CLI reports. */
const merged = (plan: Plan): Merged => {
	const before = projectLoaded(plan);
	if (!plan.addToConfig) {
		return {
			refused: null,
			loaded: plan.project.exists ? before : null,
			next: { kept: [], declare: askNames(plan) },
		};
	}
	if (plan.declared !== null && !plan.force)
		return { refused: plan.declared };
	const asks = asking(plan);
	const on = (s: Service) => (asked(plan, s) ? true : before.services[s]);
	const services = {
		auth: on("auth"),
		dataApi: on("dataApi"),
		aiGateway: on("aiGateway"),
		realtime: on("realtime"),
	};
	const buckets = { ...before.buckets };
	const triggers = { ...before.triggers };
	const kept = new Set<string>();
	for (const m of asks) {
		for (const b of m.buckets) {
			if (plan.project.buckets.some((p) => p.name === b.name))
				kept.add(`buckets.${b.name}`);
			else buckets[b.name] ??= { access: b.access ?? "private" };
		}
		for (const t of m.triggers) {
			if (plan.project.triggers.some((p) => p.name === t.name)) {
				kept.add(`triggers.${t.name}`);
				continue;
			}
			const path = m.route ?? t.functionPath;
			triggers[t.name] = {
				...(t.kind === "schedule"
					? { type: "schedule", function: m.slug, cron: t.cron }
					: {
							type: "storage_object_created",
							function: m.slug,
							bucket: t.bucket,
							...(t.prefix === null ? {} : { prefix: t.prefix }),
						}),
				...(path === null || path === "/"
					? {}
					: { functionPath: path }),
			};
		}
	}
	const scaffolded = [
		...new Set(plan.modules.filter((m) => m.selected).map((m) => m.slug)),
	];
	const slugs = [
		...new Set([...before.functions.slugs, ...scaffolded]),
	].sort();
	const loaded: Loaded = {
		services,
		buckets,
		triggers,
		functions: { slugs, declared: before.functions.declared },
	};
	return {
		refused: null,
		loaded,
		next: { kept: [...kept].sort(), declare: [] },
	};
};

// Driver

const PACKAGE_ROOT = fileURLToPath(new URL("../../", import.meta.url));

const listFiles = (root: string): Record<string, string> => {
	const files: Record<string, string> = {};
	const walk = (dir: string) => {
		for (const entry of readdirSync(dir)) {
			const path = join(dir, entry);
			if (statSync(path).isDirectory()) walk(path);
			else files[relative(root, path)] = readFileSync(path, "utf8");
		}
	};
	walk(root);
	return files;
};

const sorted = <T>(record: Record<string, T> | undefined): Record<string, T> =>
	Object.fromEntries(
		Object.entries(record ?? {}).sort(([a], [b]) => a.localeCompare(b)),
	);
const fields = (value: object): Record<string, unknown> => sorted({ ...value });

/** The Next: steps that name what neon.ts kept, and what to declare by hand. */
const KEPT_STEP = /already declares (.+), so it keeps yours\./;
const DECLARE_STEP = /^Declare what the template needs in neon\.ts: (.+)\.$/;
const named = (steps: readonly string[], pattern: RegExp): string[] => {
	const names = steps
		.map((step) => pattern.exec(step)?.[1])
		.find((n) => n !== undefined);
	return names === undefined ? [] : names.split(", ").sort();
};

/** The parts of a loaded `neon.ts` the laws speak about, as plain data. */
const observedConfig = (
	config: Awaited<ReturnType<typeof loadConfigFromFile>>["config"],
	declared: string | null,
) => ({
	services: {
		auth: config.auth ?? null,
		dataApi: config.dataApi ?? null,
		aiGateway: config.aiGateway ?? null,
		realtime: config.preview?.realtime ?? null,
	},
	buckets: sorted(
		Object.fromEntries(
			Object.entries(config.buckets ?? {}).map(([name, b]) => [
				name,
				{ access: b.access ?? "private" },
			]),
		),
	),
	triggers: sorted(
		Object.fromEntries(
			Object.entries(config.triggers ?? {}).map(([name, t]) => [
				name,
				fields(t),
			]),
		),
	),
	functions: {
		slugs: Object.keys(config.functions ?? {}).sort(),
		declared:
			declared === null
				? null
				: (config.functions?.[declared]?.source ?? null),
	},
});

/** Writes the template and the project, runs the scaffold, and records what the user gets. */
const runScaffold = async (
	plan: Plan,
	observe: (checkpoint: string, value: unknown) => void,
	render: (m: Module) => string,
): Promise<void> => {
	const registryDir = mkdtempSync(join(tmpdir(), "template-config-oracle-"));
	const projectDir = mkdtempSync(
		join(PACKAGE_ROOT, "node_modules", ".template-config-oracle-"),
	);
	try {
		const templateDir = join(registryDir, TEMPLATE_ID);
		mkdirSync(join(templateDir, "functions"), { recursive: true });
		writeFileSync(
			join(registryDir, "registry.json"),
			JSON.stringify({
				templates: [
					{
						id: TEMPLATE_ID,
						title: "Probe",
						description: "A generated template.",
						path: `${TEMPLATE_ID}/template.json`,
						categories: ["first-party"],
					},
				],
			}),
		);
		writeFileSync(
			join(templateDir, "template.json"),
			JSON.stringify(templateJson(plan)),
		);
		for (const m of plan.modules) {
			writeFileSync(
				join(templateDir, "functions", `${m.id}.ts`),
				'export default { fetch: () => new Response("ok") };\n',
			);
			if (m.ships)
				writeFileSync(join(templateDir, moduleFile(m)), render(m));
		}
		if (plan.project.exists) {
			writeFileSync(
				join(projectDir, "neon.ts"),
				renderProject(plan.project, plan.declared),
			);
		}
		writeFileSync(join(projectDir, "app.ts"), "export default {};\n");
		const before = listFiles(projectDir);

		const registry = await openRegistry({ kind: "dir", dir: registryDir });
		try {
			const result = await scaffoldFromTemplate({
				template: TEMPLATE_ID,
				cwd: projectDir,
				registry,
				interactive: false,
				install: false,
				force: plan.force,
				addToConfig: plan.addToConfig,
				...(plan.layout === "separate" ? {} : { slug: ROUTER_SLUG }),
				...(plan.layout === "none"
					? {}
					: {
							operations: plan.modules
								.filter((m) => m.selected)
								.map((m) => m.id),
						}),
			});
			if (result.cancelled) throw new Error("the scaffold was cancelled");
			const path = join(projectDir, "neon.ts");
			observe(
				"loaded",
				existsSync(path)
					? observedConfig(
							(await loadConfigFromFile({ path })).config,
							plan.declared,
						)
					: null,
			);
			observe("next", {
				kept: named(result.nextSteps, KEPT_STEP),
				declare: named(result.nextSteps, DECLARE_STEP),
			});
		} catch (error) {
			observe(
				"error",
				error instanceof Error ? error.message : String(error),
			);
			observe(
				"unchanged",
				JSON.stringify(listFiles(projectDir)) ===
					JSON.stringify(before),
			);
		}
	} finally {
		rmSync(registryDir, { recursive: true, force: true });
		rmSync(projectDir, { recursive: true, force: true });
	}
};

const literalDriver = (
	plan: Plan,
	observe: (checkpoint: string, value: unknown) => void,
) =>
	runScaffold(plan, observe, (m) =>
		renderModuleConfig(m, plan.style).lines.join("\n"),
	);

const record = (value: unknown): Record<string, unknown> => {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error(`expected an object, got ${JSON.stringify(value)}`);
	}
	return { ...value };
};
const strings = (value: unknown): string[] => {
	if (
		!Array.isArray(value) ||
		!value.every((v): v is string => typeof v === "string")
	) {
		throw new Error(`expected strings, got ${JSON.stringify(value)}`);
	}
	return value;
};

const at = (observations: ReadonlyArray<Observation>, checkpoint: string) =>
	observations.find((o) => o.checkpoint === checkpoint);

const errorVerdict = (
	observations: ReadonlyArray<Observation>,
	law: string,
): Verdict | undefined => {
	const error = at(observations, "error");
	return error
		? violation("error", `production threw: ${String(error.value)}`, law)
		: undefined;
};

// Reach

const reachedMerge = (plan: Plan): string[] => {
	const asks = asking(plan);
	const states: string[] = [];
	if (
		SERVICES.some(
			(s) =>
				plan.project.services[s] === false &&
				asks.some((m) => m.services[s] === true),
		)
	)
		states.push("service turned on from false");
	if (
		asks.some((m) =>
			SERVICES.some(
				(s) =>
					m.services[s] === false &&
					plan.project.services[s] === true,
			),
		)
	)
		states.push("template false leaves project true");
	if (
		asks.some((m) =>
			m.buckets.some((b) =>
				plan.project.buckets.some((p) => p.name === b.name),
			),
		)
	)
		states.push("bucket kept");
	if (
		asks.some((m) =>
			m.triggers.some((t) =>
				plan.project.triggers.some((p) => p.name === t.name),
			),
		)
	)
		states.push("trigger kept");
	if (
		plan.modules.some(
			(m) =>
				!m.selected &&
				m.ships &&
				(m.triggers.length > 0 || m.buckets.length > 0),
		)
	)
		states.push("unselected module asks");
	if (plan.layout === "router" && asks.some((m) => m.triggers.length > 0))
		states.push("router trigger");
	if (
		plan.layout !== "router" &&
		asks.some((m) => m.triggers.some((t) => t.functionPath === "/"))
	)
		states.push("root path");
	if (plan.style.comments && plan.modules.some((m) => m.ships))
		states.push("comments in template");
	if (!plan.project.exists) states.push("no neon.ts");
	if (plan.declared !== null) {
		states.push(
			plan.force ? "function already declared" : "declared without force",
		);
	}
	if (!plan.addToConfig && asking(plan).length > 0)
		states.push("not added to config");
	return states;
};

// Shared constructed histories

const quietModule: ModuleHistory = {
	ships: false,
	selected: false,
	services: QUIET,
	buckets: [],
	triggers: [],
};
const base = (overrides: Partial<History>): History => ({
	layout: "separate",
	count: 2,
	modules: [quietModule, quietModule, quietModule],
	access: { uploads: null, images: "private", drops: "public_read" },
	project: {
		exists: true,
		declares: false,
		services: QUIET,
		buckets: [],
		triggers: [],
	},
	style: {
		quote: '"',
		quoteKeys: false,
		comments: false,
		trailingCommas: true,
	},
	addToConfig: true,
	force: true,
	...overrides,
});
const asker = (overrides: Partial<ModuleHistory>): ModuleHistory => ({
	...quietModule,
	ships: true,
	selected: true,
	...overrides,
});
const schedule = (
	name: string,
	functionPath: string | null = null,
): TriggerAsk => ({
	name,
	kind: "schedule",
	cron: "0 * * * *",
	bucket: "uploads",
	functionPath,
	prefix: null,
});

const MERGE_STATES = [
	"service turned on from false",
	"template false leaves project true",
	"bucket kept",
	"trigger kept",
	"unselected module asks",
	"router trigger",
	"root path",
	"comments in template",
	"no neon.ts",
	"function already declared",
	"declared without force",
	"not added to config",
];

const mergeConstructed = [
	{
		name: "no neon.ts",
		enters: ["no neon.ts"],
		build: (): History =>
			base({
				project: {
					exists: false,
					declares: false,
					services: QUIET,
					buckets: [],
					triggers: [],
				},
				modules: [
					asker({
						services: { ...QUIET, aiGateway: true },
						buckets: ["images"],
					}),
					quietModule,
					quietModule,
				],
			}),
	},
	{
		name: "function already declared",
		enters: ["function already declared"],
		build: (): History =>
			base({
				layout: "none",
				count: 1,
				project: {
					exists: true,
					declares: true,
					services: QUIET,
					buckets: [],
					triggers: [],
				},
				modules: [
					asker({ services: { ...QUIET, aiGateway: true } }),
					quietModule,
					quietModule,
				],
			}),
	},
	{
		name: "declared without force",
		enters: ["declared without force"],
		build: (): History =>
			base({
				layout: "separate",
				force: false,
				project: {
					exists: true,
					declares: true,
					services: QUIET,
					buckets: [],
					triggers: [],
				},
				modules: [
					asker({ buckets: ["drops"] }),
					quietModule,
					quietModule,
				],
			}),
	},
	{
		name: "not added to config",
		enters: ["not added to config"],
		build: (): History =>
			base({
				addToConfig: false,
				modules: [
					asker({
						services: {
							auth: true,
							dataApi: true,
							aiGateway: true,
							realtime: true,
						},
						buckets: ["uploads"],
						triggers: [schedule("tick")],
					}),
					asker({
						buckets: ["uploads"],
						triggers: [schedule("digest")],
					}),
					quietModule,
				],
			}),
	},
	{
		name: "service turned on from false",
		enters: ["service turned on from false"],
		build: (): History =>
			base({
				project: {
					exists: true,
					declares: false,
					services: {
						auth: false,
						dataApi: null,
						aiGateway: false,
						realtime: false,
					},
					buckets: [],
					triggers: [],
				},
				modules: [
					asker({
						services: {
							auth: null,
							dataApi: null,
							aiGateway: true,
							realtime: true,
						},
					}),
					quietModule,
					quietModule,
				],
			}),
	},
	{
		name: "template false leaves project true",
		enters: ["template false leaves project true"],
		build: (): History =>
			base({
				project: {
					exists: true,
					declares: false,
					services: {
						auth: true,
						dataApi: null,
						aiGateway: true,
						realtime: null,
					},
					buckets: [],
					triggers: [],
				},
				modules: [
					asker({
						services: {
							auth: false,
							dataApi: null,
							aiGateway: false,
							realtime: false,
						},
					}),
					quietModule,
					quietModule,
				],
			}),
	},
	{
		name: "kept",
		enters: ["bucket kept", "trigger kept"],
		build: (): History =>
			base({
				project: {
					exists: true,
					declares: false,
					services: QUIET,
					buckets: [{ name: "uploads", access: "public_read" }],
					triggers: [{ name: "tick", cron: "* * * * *" }],
				},
				modules: [
					asker({
						buckets: ["uploads", "images"],
						triggers: [schedule("tick"), schedule("cleanup")],
					}),
					quietModule,
					quietModule,
				],
			}),
	},
	{
		name: "unselected module asks",
		enters: ["unselected module asks"],
		build: (): History =>
			base({
				modules: [
					asker({ buckets: ["images"] }),
					{
						...asker({
							buckets: ["drops"],
							triggers: [schedule("describe")],
						}),
						selected: false,
					},
					quietModule,
				],
				count: 2,
			}),
	},
	{
		name: "router trigger",
		enters: ["router trigger"],
		build: (): History =>
			base({
				layout: "router",
				modules: [
					quietModule,
					asker({
						triggers: [
							{
								...schedule("digest"),
								kind: "storage",
								bucket: "drops",
								prefix: "a//b/",
							},
						],
					}),
					quietModule,
				],
			}),
	},
	{
		name: "root path",
		enters: ["root path"],
		build: (): History =>
			base({
				layout: "none",
				count: 1,
				modules: [
					asker({
						triggers: [
							schedule("tick", "/"),
							schedule("cleanup", "/run/now"),
						],
					}),
					quietModule,
					quietModule,
				],
			}),
	},
	{
		name: "comments in template",
		enters: ["comments in template"],
		build: (): History =>
			base({
				style: {
					quote: "'",
					quoteKeys: true,
					comments: true,
					trailingCommas: false,
				},
				modules: [
					asker({
						services: {
							auth: true,
							dataApi: true,
							aiGateway: null,
							realtime: null,
						},
						triggers: [
							{
								...schedule("cleanup"),
								kind: "storage",
								bucket: "images",
								prefix: "it's/",
							},
						],
					}),
					quietModule,
					quietModule,
				],
			}),
	},
];

// What the project gets

const GETS = "what the project gets";
oracleProperty({
	id: "template-config-what-the-project-gets",
	law: {
		statement:
			"For every project neon.ts and every template whose selected modules ship literal neon.ts files, after neon functions new the loaded neon.ts turns on each service the project or a selected module turns on and leaves the others as the project set them, keeps every bucket and trigger the project declared, and adds each asked bucket and trigger whose name is new, bound to the scaffolded slug (in a router template, posting to the operation's route, and leaving out a functionPath of /). When neon.ts already declares a slug the scaffold writes and --force is not passed, it fails naming that slug and the project is unchanged.",
		authority:
			"packages/cli/README.md, functions new: a service any selected function turns on 'is turned on, including one set to false'; 'Buckets and triggers are added by name, and one that neon.ts already declares is kept as it is'; 'Each trigger is bound to the function its module is scaffolded as; in a router template it posts to the operation's route'; 'Nothing is written until every check passes: … a slug neon.ts already declares needs --slug, --force, or --no-add-to-config'. neondatabase/neon-pkgs#1417's merge table, and 'A functionPath of / is left out'.",
		limits: "Bucket access is compared with unset read as private. dataApi with an external auth provider, preview keys other than realtime, and trigger types other than schedule and storage_object_created are not generated. Escaped strings are not generated.",
	},
	owns: [
		"src/functions/template_config.ts#parseTemplateConfig",
		"src/functions/scaffold.ts#templateConfigEdits",
		"src/functions/scaffold.ts#planConfigRegistration",
	],
	histories: {
		arbitrary: history,
		runs: 30,
		fixedSeeds: [1],
		bases: 1,
		states: MERGE_STATES,
		constructed: mergeConstructed,
	},
	resolve,
	reached: reachedMerge,
	model: (plan) => {
		const result = merged(plan);
		return result.refused === null
			? { refused: null, loaded: normalized(result.loaded) }
			: { refused: result.refused, loaded: null };
	},
	driver: literalDriver,
	check: (_plan, observations, expected) => {
		if (expected.refused === null) {
			return (
				errorVerdict(observations, GETS) ??
				differs(
					"loaded",
					GETS,
					at(observations, "loaded")?.value,
					expected.loaded,
				) ??
				pass
			);
		}
		const message = String(at(observations, "error")?.value ?? "");
		return (
			differs(
				"error",
				GETS,
				message.includes(`already declares ${expected.refused}.`)
					? expected.refused
					: message,
				expected.refused,
				"neon functions new did not refuse the slug neon.ts already declares",
			) ??
			differs(
				"unchanged",
				GETS,
				at(observations, "unchanged")?.value,
				true,
				"the project changed",
			) ??
			pass
		);
	},
	calibrations: [
		{
			name: "a service the template asks for left off",
			law: GETS,
			history: { constructed: "service turned on from false" },
			corrupt: (trace) =>
				trace.map((o) =>
					o.checkpoint === "loaded"
						? {
								...o,
								value: {
									...record(o.value),
									services: {
										...record(record(o.value).services),
										aiGateway: false,
									},
								},
							}
						: o,
				),
		},
		{
			name: "the project's bucket overwritten by the template's",
			law: GETS,
			history: { constructed: "kept" },
			corrupt: (trace) =>
				trace.map((o) =>
					o.checkpoint === "loaded"
						? {
								...o,
								value: {
									...record(o.value),
									buckets: {
										...record(record(o.value).buckets),
										uploads: { access: "private" },
									},
								},
							}
						: o,
				),
		},
		{
			name: "a router trigger bound to the module's own name",
			law: GETS,
			history: { constructed: "router trigger" },
			corrupt: (trace) =>
				trace.map((o) =>
					o.checkpoint === "loaded"
						? {
								...o,
								value: {
									...record(o.value),
									triggers: Object.fromEntries(
										Object.entries(
											record(record(o.value).triggers),
										).map(([k, v]) => [
											k,
											k === "digest"
												? {
														...record(v),
														function: "beta",
													}
												: v,
										]),
									),
								},
							}
						: o,
				),
		},
	],
});

// Reported as kept

const KEPT = "reported in next";
oracleProperty({
	id: "template-config-reported-in-next",
	law: {
		statement:
			"For every project neon.ts and every template whose selected modules ship literal neon.ts files, the Next: steps name exactly the asked buckets and triggers that the project already declared, as buckets.<name> and triggers.<name>; with --no-add-to-config they name every ask (services as aiGateway: true, preview.realtime: true, and so on) and nothing as kept.",
		authority:
			"packages/cli/README.md, functions new: one that neon.ts already declares 'is kept as it is and named under Next:'; 'With --no-add-to-config, Next: lists what to declare by hand.' ConfigRegistration.kept JSDoc in src/functions/scaffold.ts.",
		limits: "Compared as sets; the wording around the names is not checked.",
	},
	owns: [
		"src/functions/scaffold.ts#planConfigRegistration",
		"src/functions/scaffold.ts#describeEdit",
	],
	histories: {
		arbitrary: history,
		runs: 30,
		fixedSeeds: [1],
		bases: 1,
		states: ["bucket kept", "trigger kept", "not added to config"],
		measured: MERGE_STATES.filter(
			(s) =>
				![
					"bucket kept",
					"trigger kept",
					"not added to config",
				].includes(s),
		),
		constructed: mergeConstructed.filter(
			(c) => c.name === "kept" || c.name === "not added to config",
		),
	},
	// A refused scaffold reports nothing; what the project gets owns that refusal.
	resolve: (h: History): Plan => ({ ...resolve(h), force: true }),
	reached: reachedMerge,
	model: (plan) => {
		const result = merged(plan);
		if (result.refused !== null)
			throw new Error("a forced scaffold is never refused");
		return result.next;
	},
	driver: literalDriver,
	check: (_plan, observations, expected) =>
		errorVerdict(observations, KEPT) ??
		differs("next", KEPT, at(observations, "next")?.value, expected) ??
		pass,
	calibrations: [
		{
			name: "a kept trigger left out of the report",
			law: KEPT,
			history: { constructed: "kept" },
			corrupt: (trace) =>
				trace.map((o) =>
					o.checkpoint === "next"
						? {
								...o,
								value: {
									...record(o.value),
									kept: strings(record(o.value).kept).filter(
										(k) => k !== "triggers.tick",
									),
								},
							}
						: o,
				),
		},
	],
});

// Literal values only

/** Values and properties the reader must refuse, each a valid TypeScript expression or member. */
const NOT_LITERAL = [
	{ kind: "value", text: "TITLE" },
	{ kind: "value", text: 'String("x")' },
	{ kind: "value", text: "process.env.TITLE" },
	{ kind: "value", text: "`x`" },
	{ kind: "value", text: '["x"]' },
	{ kind: "value", text: '"a" + "b"' },
	{ kind: "value", text: "(globalThis.ran = true)" },
	{ kind: "property", text: "...extra" },
	{ kind: "property", text: "title" },
	{ kind: "property", text: 'title() { return "x"; }' },
	{ kind: "property", text: '["title"]: "x"' },
	{ kind: "property", text: "__proto__: {}" },
	{ kind: "repeated" },
	{ kind: "value", text: '"x" as const' },
	{ kind: "value", text: 'process.env.AUTH === "on"' },
] as const satisfies readonly Injection[];

/** The part of the refusal that says why: the value it read, or the rule the property broke. */
const reasonOf = (injection: Injection): string =>
	injection.kind === "value"
		? `sets \`${injection.text}\``
		: injection.kind === "property" &&
				injection.text.startsWith("__proto__")
			? "uses the key __proto__"
			: "Only `key: value` is read";

/** `top`: the break is a top-level property of the config object, else in the functions entry. */
type LiteralHistory = {
	base: History;
	injection: number;
	target: number;
	top: boolean;
};

type LiteralPlan = Plan & {
	injection: Injection;
	target: Module;
	top: boolean;
};

const resolveLiteral = (h: LiteralHistory): LiteralPlan => {
	const plan = resolve(h.base);
	const selected = plan.modules.filter((m) => m.selected);
	const target = selected[h.target % selected.length] ?? plan.modules[0];
	if (!target) throw new Error("a plan has at least one module");
	target.ships = true;
	// A top-level break sets auth or aiGateway, so the file must not set them too.
	if (h.top)
		target.services = {
			...target.services,
			auth: null,
			dataApi: null,
			aiGateway: null,
		};
	return {
		...plan,
		injection: NOT_LITERAL[h.injection] ?? NOT_LITERAL[0],
		target,
		top: h.top,
	};
};

/** The target's file with its break, and the line the break is on. */
const literalFile = (plan: LiteralPlan): { text: string; line: number } => {
	if (!plan.top) {
		const rendered = renderModuleConfig(
			plan.target,
			plan.style,
			plan.injection,
		);
		return {
			text: rendered.lines.join("\n"),
			line:
				plan.injection.kind === "value"
					? rendered.nameLine
					: rendered.propertyLine,
		};
	}
	const lines = renderModuleConfig(plan.target, plan.style).lines;
	const header = lines.indexOf("export default defineConfig({");
	const added =
		plan.injection.kind === "value"
			? [`\taiGateway: ${plan.injection.text},`]
			: plan.injection.kind === "property"
				? [`\t${plan.injection.text},`]
				: ["\tauth: true,", "\tauth: false,"];
	return {
		text: [
			...lines.slice(0, header + 1),
			...added,
			...lines.slice(header + 1),
		].join("\n"),
		line: header + 1 + added.length,
	};
};

const LITERAL = "literal values only";
const REFUSAL = /^Invalid registry file (\S+): line (\d+) /;

oracleProperty({
	id: "template-config-literal-values-only",
	law: {
		statement:
			"For every template where one value in a selected module's neon.ts is not an object literal, string, number, true, or false, or one property is not key: value (a spread, shorthand, method, computed key, repeated key, or __proto__), neon functions new fails with an error that names that file, the line of that value or property, and the value it read or the rule the property broke, and the project is unchanged.",
		authority:
			"packages/cli/README.md, functions new: 'The file is read as data and never run, so it can only hold literal values'; src/functions/template_config.ts: 'scanned for literal values and never run'; neondatabase/neon-pkgs#1417: 'Invalid registry file functions/job.neon.ts: line 5 sets `process.env.AUTH === 'on'`', and 'Keys are key: value only: spreads, shorthand, methods, repeated keys, and __proto__ are refused'.",
		limits: "One break per file, in the module's functions entry or as a top-level property. Whether an expression would have run is observed for one assignment to globalThis.",
	},
	owns: ["src/functions/template_config.ts#parseTemplateConfig"],
	histories: {
		arbitrary: fc.record({
			base: history,
			injection: fc.integer({ min: 0, max: NOT_LITERAL.length - 1 }),
			target: fc.integer({ min: 0, max: 2 }),
			top: fc.boolean(),
		}),
		runs: 30,
		fixedSeeds: [1],
		bases: 1,
		states: [
			"non-literal value",
			"non key-value property",
			"prototype key",
			"repeated key",
			"top-level break",
		],
		measured: MERGE_STATES,
		constructed: [
			{
				name: "an expression that would run",
				enters: ["non-literal value"],
				build: (g): LiteralHistory => ({ ...g, injection: 6 }),
			},
			{
				name: "an identifier",
				enters: ["non-literal value"],
				build: (g): LiteralHistory => ({ ...g, injection: 0 }),
			},
			{
				name: "a string followed by more",
				enters: ["non-literal value"],
				build: (g): LiteralHistory => ({ ...g, injection: 13 }),
			},
			{
				name: "the documented top-level expression",
				enters: ["non-literal value", "top-level break"],
				build: (g): LiteralHistory => ({
					...g,
					injection: 14,
					top: true,
				}),
			},
			{
				name: "a top-level repeated key",
				enters: ["repeated key", "top-level break"],
				build: (g): LiteralHistory => ({
					...g,
					injection: 12,
					top: true,
				}),
			},
			{
				name: "a spread",
				enters: ["non key-value property"],
				build: (g): LiteralHistory => ({ ...g, injection: 7 }),
			},
			{
				name: "__proto__",
				enters: ["prototype key", "non key-value property"],
				build: (g): LiteralHistory => ({ ...g, injection: 11 }),
			},
			{
				name: "a repeated key",
				enters: ["repeated key"],
				build: (g): LiteralHistory => ({ ...g, injection: 12 }),
			},
		],
	},
	resolve: resolveLiteral,
	reached: (plan) => [
		...reachedMerge(plan),
		plan.injection.kind === "value"
			? "non-literal value"
			: plan.injection.kind === "repeated"
				? "repeated key"
				: "non key-value property",
		...(plan.injection.kind === "property" &&
		plan.injection.text.startsWith("__proto__")
			? ["prototype key"]
			: []),
		...(plan.top ? ["top-level break"] : []),
	],
	model: (plan) => ({
		file: moduleFile(plan.target),
		line: literalFile(plan).line,
		reason: reasonOf(plan.injection),
	}),
	driver: async (plan, observe) => {
		Reflect.deleteProperty(globalThis, "ran");
		await runScaffold(plan, observe, (m) =>
			m.id === plan.target.id
				? literalFile(plan).text
				: renderModuleConfig(m, plan.style).lines.join("\n"),
		);
		observe("ran", Reflect.get(globalThis, "ran") === true);
	},
	check: (_plan, observations, expected) => {
		const error = at(observations, "error");
		if (!error)
			return violation(
				"error",
				"neon functions new accepted the file",
				LITERAL,
			);
		const message = String(error.value);
		const match = REFUSAL.exec(message);
		return (
			differs(
				"error",
				LITERAL,
				match
					? {
							file: match[1],
							line: Number(match[2]),
							reason: message.includes(expected.reason)
								? expected.reason
								: message,
						}
					: message,
				expected,
				"the refusal names another file, line, or reason",
			) ??
			differs(
				"unchanged",
				LITERAL,
				at(observations, "unchanged")?.value,
				true,
				"the project changed",
			) ??
			differs(
				"ran",
				LITERAL,
				at(observations, "ran")?.value,
				false,
				"the template's code ran",
			) ??
			pass
		);
	},
	calibrations: [
		{
			name: "the refusal points one line off",
			law: LITERAL,
			history: { constructed: "a spread" },
			corrupt: (trace) =>
				trace.map((o) =>
					o.checkpoint === "error"
						? {
								...o,
								value: String(o.value).replace(
									/line (\d+)/,
									(_, n) => `line ${Number(n) + 1}`,
								),
							}
						: o,
				),
		},
		{
			name: "the expression ran",
			law: LITERAL,
			history: { constructed: "an expression that would run" },
			corrupt: (trace) =>
				trace.map((o) =>
					o.checkpoint === "ran" ? { ...o, value: true } : o,
				),
		},
	],
});

// Conflicts refused

type ConflictKind = "access" | "trigger" | "router path";
type ConflictHistory = { base: History; kind: ConflictKind };
type ConflictPlan = Plan & { kind: ConflictKind; files: string[] };

/** Two selected, shipping modules that disagree, or one router module whose trigger sets a path. */
const resolveConflict = (h: ConflictHistory): ConflictPlan => {
	const layout: Layout =
		h.kind === "router path"
			? "router"
			: h.base.layout === "router"
				? "router"
				: "separate";
	const plan = resolve({
		...h.base,
		layout,
		count: Math.max(2, h.base.count),
	});
	const [first, second] = plan.modules;
	if (!first || !second) throw new Error("a conflict plan has two modules");
	first.selected = first.ships = true;
	second.selected = second.ships = true;
	if (h.kind === "access") {
		first.buckets = [
			...first.buckets.filter((b) => b.name !== "drops"),
			{ name: "drops", access: "public_read" },
		];
		second.buckets = [
			...second.buckets.filter((b) => b.name !== "drops"),
			{ name: "drops", access: "private" },
		];
		return {
			...plan,
			kind: h.kind,
			files: [moduleFile(first), moduleFile(second)],
		};
	}
	if (h.kind === "trigger") {
		first.triggers = [
			...first.triggers.filter((t) => t.name !== "shared"),
			schedule("shared"),
		];
		second.triggers = [
			...second.triggers.filter((t) => t.name !== "shared"),
			schedule("shared"),
		];
		return {
			...plan,
			kind: h.kind,
			files: [moduleFile(first), moduleFile(second)],
		};
	}
	second.triggers = [...second.triggers, schedule("routed", "/elsewhere")];
	return { ...plan, kind: h.kind, files: [moduleFile(second)] };
};

const CONFLICT = "conflicts refused";
oracleProperty({
	id: "template-config-conflicts-refused",
	law: {
		statement:
			"For every template where two selected modules' neon.ts files declare one bucket with different access (unset counts as private) or one trigger name, or a router module's trigger sets functionPath, neon functions new fails with an error that starts with one of those files and names each of them, and the project is unchanged.",
		authority:
			"neondatabase/neon-pkgs#1417: 'Template errors: refused before anything is written', listing these three; packages/cli/README.md, functions new: a router template's trigger 'leaves out functionPath'.",
		limits: "Which of two conflicting files the error starts with is free; the wording around the file names is not checked.",
	},
	owns: ["src/functions/scaffold.ts#templateConfigEdits"],
	histories: {
		arbitrary: fc.record({
			base: history,
			kind: fc.constantFrom<ConflictKind>(
				"access",
				"trigger",
				"router path",
			),
		}),
		runs: 20,
		fixedSeeds: [1],
		bases: 1,
		states: ["access conflict", "trigger conflict", "router path"],
		measured: MERGE_STATES,
		constructed: [
			{
				name: "access",
				enters: ["access conflict"],
				build: (g): ConflictHistory => ({ ...g, kind: "access" }),
			},
			{
				name: "trigger",
				enters: ["trigger conflict"],
				build: (g): ConflictHistory => ({ ...g, kind: "trigger" }),
			},
			{
				name: "router path",
				enters: ["router path"],
				build: (g): ConflictHistory => ({ ...g, kind: "router path" }),
			},
		],
	},
	resolve: resolveConflict,
	reached: (plan) => [
		...reachedMerge(plan),
		plan.kind === "access"
			? "access conflict"
			: plan.kind === "trigger"
				? "trigger conflict"
				: "router path",
	],
	model: (plan) => plan.files,
	driver: literalDriver,
	check: (_plan, observations, expected) => {
		const error = at(observations, "error");
		if (!error)
			return violation(
				"error",
				"neon functions new accepted the conflict",
				CONFLICT,
			);
		const message = String(error.value);
		const file = /^(functions\/\S+\.neon\.ts): /.exec(message)?.[1];
		if (
			!file ||
			!expected.includes(file) ||
			!expected.every((f) => message.includes(f))
		) {
			return violation(
				"error",
				`the error does not name ${expected.join(" and ")}: ${message}`,
				CONFLICT,
			);
		}
		return (
			differs(
				"unchanged",
				CONFLICT,
				at(observations, "unchanged")?.value,
				true,
				"the project changed",
			) ?? pass
		);
	},
	calibrations: [
		{
			name: "the conflict accepted",
			law: CONFLICT,
			history: { constructed: "access" },
			corrupt: (trace) => trace.filter((o) => o.checkpoint !== "error"),
		},
		{
			name: "the project written before the refusal",
			law: CONFLICT,
			history: { constructed: "trigger" },
			corrupt: (trace) =>
				trace.map((o) =>
					o.checkpoint === "unchanged" ? { ...o, value: false } : o,
				),
		},
	],
});

// Only what a template may declare

/**
 * A file that breaks the template rules: a key a template can't set, a service set to something
 * other than true or false, not exactly one function, a reference `defineConfig` refuses, an
 * object nested past the cap, or no `defineConfig({ … })` at all. `mentions` is what the refusal
 * must name so its reader can find the problem.
 */
type Shape = {
	name: string;
	mentions: string;
	edit: (lines: string[]) => string[];
};

const HEADER = "export default defineConfig({";
/** Inserts `added` after the first line that starts with `marker`, quoted or not. */
const after = (lines: string[], marker: string, added: string): string[] => {
	const bare = marker.replace(/:$/, "");
	const at = lines.findIndex((line) => {
		const trimmed = line.trim();
		return (
			trimmed.startsWith(marker) ||
			trimmed.startsWith(`"${bare}":`) ||
			trimmed.startsWith(`'${bare}':`)
		);
	});
	if (at === -1) throw new Error(`no line starting with ${marker}`);
	return [...lines.slice(0, at + 1), added, ...lines.slice(at + 1)];
};
const nested = (depth: number): string =>
	`${"{ a: ".repeat(depth)}true${" }".repeat(depth)}`;
const SERVICE_KEYS = [
	{ key: "auth", line: (v: string) => `\tauth: ${v},` },
	{ key: "dataApi", line: (v: string) => `\tdataApi: ${v},` },
	{ key: "aiGateway", line: (v: string) => `\taiGateway: ${v},` },
	{ key: "realtime", line: (v: string) => `\tpreview: { realtime: ${v} },` },
] as const;

const SHAPES: readonly Shape[] = [
	{
		name: "a key a template can't set",
		mentions: "not branch",
		edit: (l) => after(l, HEADER, `\tbranch: "main",`),
	},
	{
		name: "preview set to true",
		mentions: "preview",
		edit: (l) => after(l, HEADER, "\tpreview: true,"),
	},
	{
		name: "preview with another key",
		mentions: "preview",
		edit: (l) => after(l, HEADER, "\tpreview: { buckets: {} },"),
	},
	// Every service, each set to a number, a string, and its object form.
	...SERVICE_KEYS.flatMap(({ key, line }) =>
		(
			[
				["a number", "1"],
				["a string", '"yes"'],
				["its object form", "{ enabled: true }"],
			] as const
		).map(
			([form, value]): Shape => ({
				name: `${key} set to ${form}`,
				mentions: key,
				edit: (l) => after(l, HEADER, line(value)),
			}),
		),
	),
	{
		name: "two functions",
		mentions: "functions",
		edit: (l) =>
			after(
				l,
				"functions:",
				`\t\textra: { name: "Extra", source: "./extra.ts" },`,
			),
	},
	// Built by shapedConfig: a storage trigger whose bucket the file does not declare.
	{
		name: "a trigger on an undeclared bucket",
		mentions: '"missing"',
		edit: (l) => l,
	},
	// The cap is 16 levels below the config object: 15 is read (and \`deep\` then refused as a
	// key), 16 and 17 are not.
	{
		name: "objects nested 15 deep",
		mentions: "not deep",
		edit: (l) => after(l, HEADER, `\tdeep: ${nested(15)},`),
	},
	{
		name: "objects nested 16 deep",
		mentions: "more than 16 deep",
		edit: (l) => after(l, HEADER, `\tdeep: ${nested(16)},`),
	},
	{
		name: "objects nested 17 deep",
		mentions: "more than 16 deep",
		edit: (l) => after(l, HEADER, `\tdeep: ${nested(17)},`),
	},
	{
		name: "an object followed by more",
		mentions: "{} as const",
		edit: (l) => after(l, HEADER, "\tdeep: {} as const,"),
	},
	{
		name: "no config object",
		mentions: "defineConfig",
		edit: () => ["export const config = 1;", ""],
	},
	{
		name: "defineConfig without an object",
		mentions: "object literal",
		edit: () => [
			`import { defineConfig } from "@neon/config/v1";`,
			"const base = {};",
			"export default defineConfig(base);",
			"",
		],
	},
	{
		name: "two config objects",
		mentions: "more than one",
		edit: (l) => [...l, "export const other = defineConfig({});", ""],
	},
];

type ShapeHistory = { base: History; shape: number; target: number };
type ShapePlan = Plan & { shape: Shape; target: Module };

/** The target is selected and ships a file that asks for nothing, so the break is the only problem. */
const resolveShape = (h: ShapeHistory): ShapePlan => {
	const plan = resolve(h.base);
	const selected = plan.modules.filter((m) => m.selected);
	const target = selected[h.target % selected.length] ?? plan.modules[0];
	if (!target) throw new Error("a plan has at least one module");
	target.ships = true;
	target.services = QUIET;
	target.buckets = [];
	target.triggers = [];
	return { ...plan, shape: SHAPES[h.shape] ?? SHAPES[0], target };
};

/** The target's file with the break applied. */
const shapedConfig = (plan: ShapePlan): string => {
	if (plan.shape.name === "a trigger on an undeclared bucket") {
		const withTrigger: Module = {
			...plan.target,
			triggers: [
				{
					...schedule("orphan"),
					kind: "storage",
					bucket: "drops",
					functionPath: null,
				},
			],
		};
		const lines = renderModuleConfig(withTrigger, plan.style).lines;
		return lines
			.map((line) => line.replace(str("drops", plan.style), '"missing"'))
			.join("\n");
	}
	return plan.shape
		.edit(renderModuleConfig(plan.target, plan.style).lines)
		.join("\n");
};

const DECLARABLE = "only what a template may declare";
oracleProperty({
	id: "template-config-only-what-a-template-may-declare",
	law: {
		statement:
			"For every template where a selected module's neon.ts sets a key other than auth, dataApi, aiGateway, preview.realtime, functions, buckets, and triggers, sets a service to something other than true or false, declares other than exactly one function, makes a reference defineConfig refuses, nests objects more than 16 deep, or has no single defineConfig({ … }) or export default { … } object, neon functions new fails with an error that names that file and what it refused, and the project is unchanged.",
		authority:
			"neondatabase/neon-pkgs#1417: 'It may set auth, dataApi, aiGateway, preview.realtime, buckets, triggers, and exactly one entry in functions. Anything else, such as branch or postgres, is refused with the file name'; 'objects nest at most 16 deep'; 'The extracted object then goes through defineConfig from @neon/config, so trigger and bucket declarations, and the references between them, are checked the same way as in a real neon.ts'. src/functions/template_config.ts: a template 'only says whether it needs the service'.",
		limits: "One break per file. What the refusal says beyond naming the key, value, or limit is not checked. A file nested exactly 16 deep is not generated: no declarable key holds an object that deep.",
	},
	owns: ["src/functions/template_config.ts#parseTemplateConfig"],
	histories: {
		arbitrary: fc.record({
			base: history,
			shape: fc.integer({ min: 0, max: SHAPES.length - 1 }),
			target: fc.integer({ min: 0, max: 2 }),
		}),
		runs: 30,
		fixedSeeds: [1],
		bases: 1,
		states: SHAPES.map((shape) => shape.name),
		measured: MERGE_STATES,
		constructed: SHAPES.map((shape, index) => ({
			name: shape.name,
			enters: [shape.name],
			build: (g: ShapeHistory): ShapeHistory => ({ ...g, shape: index }),
		})),
	},
	resolve: resolveShape,
	reached: (plan) => [...reachedMerge(plan), plan.shape.name],
	model: (plan) => ({
		file: moduleFile(plan.target),
		mentions: plan.shape.mentions,
	}),
	driver: (plan, observe) =>
		runScaffold(plan, observe, (m) =>
			m.id === plan.target.id
				? shapedConfig(plan)
				: renderModuleConfig(m, plan.style).lines.join("\n"),
		),
	check: (_plan, observations, expected) => {
		const error = at(observations, "error");
		if (!error)
			return violation(
				"error",
				"neon functions new accepted the file",
				DECLARABLE,
			);
		const message = String(error.value);
		const prefix = /^Invalid registry file (\S+): (?:line \d+ )?/.exec(
			message,
		);
		// Matched after the file and line, so a line number or the file name can't stand in for
		// what was refused; the list of keys a template can declare names every key, so it only
		// counts for an unknown key.
		const reason = message.slice(prefix?.[0].length ?? 0);
		const listsKeys = reason.startsWith("a template's neon.ts can declare");
		const named =
			reason.includes(expected.mentions) &&
			listsKeys === expected.mentions.startsWith("not ");
		return (
			differs(
				"error",
				DECLARABLE,
				{
					file: prefix?.[1],
					mentions: named ? expected.mentions : message,
				},
				expected,
				"the refusal names another file, or not what it refused",
			) ??
			differs(
				"unchanged",
				DECLARABLE,
				at(observations, "unchanged")?.value,
				true,
				"the project changed",
			) ??
			pass
		);
	},
	calibrations: [
		{
			name: "the unknown key accepted",
			law: DECLARABLE,
			history: { constructed: "a key a template can't set" },
			corrupt: (trace) => trace.filter((o) => o.checkpoint !== "error"),
		},
		{
			name: "the refusal without the key",
			law: DECLARABLE,
			history: { constructed: "auth set to a number" },
			corrupt: (trace) =>
				trace.map((o) =>
					o.checkpoint === "error"
						? {
								...o,
								value: String(o.value)
									.split("auth")
									.join("a service"),
							}
						: o,
				),
		},
	],
});
