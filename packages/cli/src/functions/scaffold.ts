import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import {
	asRelativeModulePath,
	type ConfigEdit,
	editNeonConfig,
	type FunctionEnvEntry,
	TYPESCRIPT_EXTENSION,
} from "../config_edit.js";
import { renderNeonConfig } from "../config_template.js";
import { readEnvFile } from "../env_file.js";
import {
	deriveFunctionSlug,
	FUNCTION_SLUG_HELP,
	FUNCTION_SLUG_PATTERN,
} from "../utils/function_slug.js";
import {
	type FunctionTemplate,
	type FunctionTemplateEnvironment,
	type FunctionTemplateOperation,
	resolveOperationById,
	type TemplateLayout,
} from "./registry.js";
import type { LoadedTemplate } from "./source.js";
import {
	type TemplateBucket,
	type TemplateConfig,
	TemplateConfigError,
	templateConfigPath,
} from "./template_config.js";

export type OperationChoice = {
	operations?: string[];
	allOperations?: boolean;
};

export const operationsFromFlags = (
	template: FunctionTemplate,
	choice: OperationChoice,
): FunctionTemplateOperation[] | undefined => {
	const operations = template.operations ?? [];
	const explicit = choice.operations ?? [];
	if (choice.allOperations && explicit.length > 0) {
		throw new Error(
			"Pass either --all-operations or --operation, not both.",
		);
	}
	if (
		operations.length === 0 &&
		(choice.allOperations || explicit.length > 0)
	) {
		throw new Error(
			`Template "${template.id}" has no operations. Remove --operation and --all-operations.`,
		);
	}
	if (choice.allOperations) return [...operations];
	if (explicit.length > 0) {
		return [...new Set(explicit)].map((id) =>
			resolveOperationById(operations, id),
		);
	}
	return undefined;
};

export type ScaffoldFile = { path: string; contents: string };

export type ScaffoldFunction = {
	slug: string;
	name: string;
	operation?: string;
	/** The function's source, relative to the target directory: a file, or `.` for it. */
	file: string;
	env: FunctionEnvEntry[];
	/** A Python function's app, declared in neon.ts with `runtime: "python314"`. */
	python?: { entrypoint: string };
};

/** A selected module's `neon.ts`, and where that module lands. */
export type ScaffoldNeeds = {
	module: string;
	slug: string;
	route?: string;
	config: TemplateConfig;
};

export type ScaffoldPlan = {
	layout: TemplateLayout;
	files: ScaffoldFile[];
	functions: ScaffoldFunction[];
	routes?: string[];
	needs: ScaffoldNeeds[];
};

const routeOf = (operation: FunctionTemplateOperation): string =>
	operation.route ?? `/${operation.id}`;

const routerSource = (
	operations: readonly FunctionTemplateOperation[],
): string => {
	const imports = operations
		.map(
			(operation, index) => `import op${index} from "./${operation.id}";`,
		)
		.join("\n");
	const entries = operations
		.map(
			(operation, index) =>
				`\t${JSON.stringify(routeOf(operation))}: op${index},`,
		)
		.join("\n");
	return `${imports}

const routes: Record<
\tstring,
\t{ fetch: (request: Request) => Response | Promise<Response> }
> = {
${entries}
};

const handler = {
\tfetch(request: Request): Response | Promise<Response> {
\t\tconst { pathname } = new URL(request.url);
\t\tconst route = routes[pathname];
\t\tif (!route) {
\t\t\treturn Response.json(
\t\t\t\t{ error: "Not found", routes: Object.keys(routes) },
\t\t\t\t{ status: 404 },
\t\t\t);
\t\t}
\t\treturn route.fetch(request);
\t},
};

export default handler;
`;
};

const sourceOf = (loaded: LoadedTemplate, path: string): string => {
	const text = loaded.sources.get(path);
	if (text === undefined) {
		throw new Error(
			`Template "${loaded.template.id}" did not load ${path}.`,
		);
	}
	return text;
};

export const planScaffold = (
	loaded: LoadedTemplate,
	operations: readonly FunctionTemplateOperation[],
	slug: string,
): ScaffoldPlan => {
	const { template } = loaded;
	const env = template.environment.map(({ name, required }) => ({
		name,
		required: required ?? true,
	}));
	if (!FUNCTION_SLUG_PATTERN.test(slug)) {
		throw new Error(
			`Invalid function slug "${slug}". ${FUNCTION_SLUG_HELP}`,
		);
	}
	const needsOf = (
		module: string,
		at: Omit<ScaffoldNeeds, "module" | "config">,
	) => {
		const config = loaded.configs.get(module);
		return config ? [{ module, ...at, config }] : [];
	};
	if (template.python) {
		// Only a `.ts` module can ship a neon.ts, so a Python template has no needs.
		return {
			layout: template.layout,
			files: template.python.files.map((file) => ({
				path: file,
				contents: sourceOf(loaded, `functions/${file}`),
			})),
			functions: [
				{
					slug,
					name: template.title,
					file: ".",
					env,
					python: { entrypoint: template.python.entrypoint },
				},
			],
			needs: [],
		};
	}
	if ((template.operations?.length ?? 0) === 0) {
		return {
			layout: template.layout,
			files: [
				{
					path: "index.ts",
					contents: sourceOf(loaded, "functions/index.ts"),
				},
			],
			functions: [{ slug, name: template.title, file: "index.ts", env }],
			needs: needsOf("functions/index.ts", { slug }),
		};
	}
	if (operations.length === 0) {
		throw new Error("Select at least one operation.");
	}
	const modules = operations.map((operation) => ({
		path: `${operation.id}.ts`,
		contents: sourceOf(loaded, operation.source),
	}));
	if (template.layout === "separate") {
		const functions = operations.map((operation) => ({
			slug: operation.slug ?? deriveFunctionSlug(operation.id),
			name: operation.title,
			operation: operation.id,
			file: `${operation.id}.ts`,
			env,
		}));
		return {
			layout: "separate",
			files: modules,
			functions,
			needs: operations.flatMap((operation, index) =>
				needsOf(operation.source, { slug: functions[index].slug }),
			),
		};
	}
	return {
		layout: "router",
		files: [
			...modules,
			{ path: "index.ts", contents: routerSource(operations) },
		],
		functions: [{ slug, name: template.title, file: "index.ts", env }],
		routes: operations.map(routeOf),
		needs: operations.flatMap((operation) =>
			needsOf(operation.source, { slug, route: routeOf(operation) }),
		),
	};
};

// Only a module with a neon.ts has needs, so the fallback never shows.
const configFile = (module: string): string =>
	templateConfigPath(module) ?? module;

const templateError = (needs: ScaffoldNeeds, message: string): Error =>
	new TemplateConfigError(`${configFile(needs.module)}: ${message}`);

/**
 * The `neon.ts` edits that give every selected function what its template's `neon.ts` asks
 * for. A service any of them needs is turned on; buckets and triggers are merged by name.
 */
export const templateConfigEdits = (
	needs: readonly ScaffoldNeeds[],
): ConfigEdit[] => {
	const any = (key: "auth" | "dataApi" | "aiGateway" | "realtime") =>
		needs.some(({ config }) => config[key]);
	const edits: ConfigEdit[] = [];
	if (any("auth")) edits.push({ kind: "service", service: "auth" });
	if (any("dataApi")) edits.push({ kind: "service", service: "data-api" });
	if (any("aiGateway"))
		edits.push({ kind: "service", service: "ai-gateway" });
	if (any("realtime")) edits.push({ kind: "realtime", enabled: true });

	const buckets = new Map<
		string,
		{ needs: ScaffoldNeeds; bucket: TemplateBucket }
	>();
	for (const need of needs) {
		for (const bucket of need.config.buckets) {
			const seen = buckets.get(bucket.name);
			const access = (b: TemplateBucket) => b.access ?? "private";
			if (seen && access(seen.bucket) !== access(bucket)) {
				throw templateError(
					need,
					`bucket ${bucket.name} has a different access than in ${configFile(seen.needs.module)}.`,
				);
			}
			buckets.set(bucket.name, { needs: need, bucket });
		}
	}
	for (const { bucket } of buckets.values()) {
		edits.push({ kind: "bucket", ...bucket });
	}

	const triggers = new Map<string, ScaffoldNeeds>();
	for (const need of needs) {
		for (const trigger of need.config.triggers) {
			const seen = triggers.get(trigger.name);
			if (seen) {
				throw templateError(
					need,
					`trigger ${trigger.name} is also declared in ${configFile(seen.module)}.`,
				);
			}
			triggers.set(trigger.name, need);
			// A router function dispatches on the exact path, so the trigger posts to the route.
			if (
				need.route !== undefined &&
				trigger.functionPath !== undefined
			) {
				throw templateError(
					need,
					`triggers.${trigger.name} sets functionPath, but this template is a router: each trigger posts to its operation's route.`,
				);
			}
			const functionPath = need.route ?? trigger.functionPath;
			const { functionPath: _, ...rest } = trigger;
			edits.push({
				kind: "trigger",
				...rest,
				function: need.slug,
				...(functionPath !== undefined && functionPath !== "/"
					? { functionPath }
					: {}),
			});
		}
	}
	return edits;
};

/** How an edit reads in next steps, when it could not be or was not applied. */
export const describeEdit = (edit: ConfigEdit): string => {
	switch (edit.kind) {
		case "service":
			return {
				auth: "auth: true",
				"data-api": "dataApi: true",
				search: "search: true",
				"ai-gateway": "aiGateway: true",
			}[edit.service];
		case "realtime":
			return `preview.realtime: ${edit.enabled}`;
		case "bucket":
			return `buckets.${edit.name}`;
		case "trigger":
			return `triggers.${edit.name}`;
		case "function":
			return `functions.${edit.slug}`;
	}
};

export const collidingFiles = (
	targetDir: string,
	files: readonly ScaffoldFile[],
): string[] =>
	files
		.filter(({ path, contents }) => {
			const target = join(targetDir, path);
			return (
				existsSync(target) && readFileSync(target, "utf8") !== contents
			);
		})
		.map(({ path }) => path);

export const writeScaffold = (
	targetDir: string,
	files: readonly ScaffoldFile[],
): void => {
	mkdirSync(targetDir, { recursive: true });
	for (const { path, contents } of files) {
		mkdirSync(dirname(join(targetDir, path)), { recursive: true });
		writeFileSync(join(targetDir, path), contents);
	}
};

/** The `@neon/config` installed for `projectRoot`: its directory in the nearest `node_modules`. */
const installedConfigDir = (projectRoot: string): string | undefined => {
	let dir = resolve(projectRoot);
	while (true) {
		const installed = join(dir, "node_modules", "@neon", "config");
		if (existsSync(join(installed, "package.json"))) return installed;
		const parent = dirname(dir);
		if (parent === dir) return undefined;
		dir = parent;
	}
};

/** The `@neon/config` version installed for `projectRoot`, from the nearest `node_modules`. */
export const installedConfigVersion = (
	projectRoot: string,
): string | undefined => {
	const dir = installedConfigDir(projectRoot);
	if (dir === undefined) return undefined;
	const parsed: unknown = JSON.parse(
		readFileSync(join(dir, "package.json"), "utf8"),
	);
	return typeof parsed === "object" &&
		parsed !== null &&
		"version" in parsed &&
		typeof parsed.version === "string"
		? parsed.version
		: undefined;
};

/**
 * Why neon.ts can't declare a python314 function with the project's own `@neon/config`, or
 * undefined when it can, or when the project has none (neon.ts then loads with the CLI's).
 * neon.ts runs the copy the project resolves, and one from before Python functions rejects
 * their `runtime`, `entrypoint` and `build`, so neon.ts would stop loading. The installed
 * copy is asked whether it knows the runtime, rather than guessed at from its version.
 */
export const pythonFunctionsConfigProblem = (
	projectRoot: string,
): string | undefined => {
	const dir = installedConfigDir(projectRoot);
	if (dir === undefined || mentions(join(dir, "dist"), "python314"))
		return undefined;
	const version = installedConfigVersion(projectRoot);
	return `The project's @neon/config${version ? ` ${version}` : ""} predates Python functions, so a neon.ts declaring one would stop loading. Upgrade @neon/config in the project first.`;
};

/**
 * The same question for `search`: a copy from before it rejects the key. It is asked whether
 * it knows the Lakebase Search extensions.
 */
export const searchConfigProblem = (
	projectRoot: string,
): string | undefined => {
	const dir = installedConfigDir(projectRoot);
	if (dir === undefined || mentions(join(dir, "dist"), "lakebase_vector"))
		return undefined;
	const version = installedConfigVersion(projectRoot);
	return `The project's @neon/config${version ? ` ${version}` : ""} predates \`search\`, so a neon.ts declaring it would stop loading. Upgrade @neon/config in the project first.`;
};

/** Whether any of the JavaScript under `dir` contains `text`. */
const mentions = (dir: string, text: string): boolean => {
	const entries = (() => {
		try {
			return readdirSync(dir, { withFileTypes: true });
		} catch {
			return [];
		}
	})();
	return entries.some((entry) => {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) {
			return entry.name !== "node_modules" && mentions(path, text);
		}
		return (
			/\.(c|m)?js$/.test(entry.name) &&
			readFileSync(path, "utf8").includes(text)
		);
	});
};

/** `{ value, required }` Function env declarations need `@neon/config` 1.13.0 or later. */
export const supportsDeclaredEnv = (version: string | undefined): boolean => {
	if (version === undefined) return true;
	const [major = 0, minor = 0] = version.split(".").map(Number);
	return major > 1 || (major === 1 && minor >= 13);
};

export type ConfigRegistration = {
	source?: string;
	created: boolean;
	changes: string[];
	alreadyDeclared: string[];
	/** Buckets and triggers the template asked for that neon.ts already declares; it keeps its own. */
	kept: string[];
};

export const planConfigRegistration = (
	configPath: string,
	targetDir: string,
	functions: readonly ScaffoldFunction[],
	edits: readonly ConfigEdit[],
	envForm: "declaration" | "process-env",
): ConfigRegistration => {
	const created = !existsSync(configPath);
	let source = created
		? renderNeonConfig([])
		: readFileSync(configPath, "utf8");
	const changes: string[] = [];
	const alreadyDeclared: string[] = [];
	for (const fn of functions) {
		const result = editNeonConfig(source, {
			kind: "function",
			slug: fn.slug,
			name: fn.name,
			source: asRelativeModulePath(
				relative(dirname(configPath), resolve(targetDir, fn.file))
					.split("\\")
					.join("/"),
			),
			env: fn.env,
			envForm,
			typescript: TYPESCRIPT_EXTENSION.test(configPath),
			...(fn.python ? { python: fn.python } : {}),
		});
		if (result.changes.length === 0) {
			alreadyDeclared.push(fn.slug);
			continue;
		}
		source = result.source;
		changes.push(...result.changes);
	}
	const kept = new Set<string>();
	for (const edit of edits) {
		const result = editNeonConfig(source, edit);
		if (
			result.changes.length === 0 &&
			(edit.kind === "bucket" || edit.kind === "trigger")
		) {
			kept.add(describeEdit(edit));
		}
		source = result.source;
		changes.push(...result.changes);
	}
	return {
		...(created || changes.length > 0 ? { source } : {}),
		created,
		changes,
		alreadyDeclared,
		kept: [...kept],
	};
};

export type EnvExamplePlan = {
	path: string;
	contents?: string;
	added: string[];
};

export const planEnvExample = (
	projectRoot: string,
	environment: readonly FunctionTemplateEnvironment[],
): EnvExamplePlan => {
	const path = join(projectRoot, ".env.example");
	const existing = existsSync(path) ? readFileSync(path, "utf8") : "";
	const declared = new Set(Object.keys(existing ? readEnvFile(path) : {}));
	const missing = environment.filter(({ name }) => !declared.has(name));
	if (missing.length === 0) return { path, added: [] };
	const block = missing
		.map(({ name, description }) => `# ${description}\n${name}=\n`)
		.join("\n");
	const separator =
		existing === "" ? "" : existing.endsWith("\n") ? "\n" : "\n\n";
	return {
		path,
		contents: `${existing}${separator}${block}`,
		added: missing.map(({ name }) => name),
	};
};
