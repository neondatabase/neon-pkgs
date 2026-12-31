import { statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
	checkFunctionLoad,
	DEFAULT_PYTHON_ENTRYPOINT,
	FUNCTION_SOURCE_ENTRIES,
	isPlatformError,
	PlatformError,
} from "@neon/config";
import {
	bundleAsIs,
	deploymentPollDelay,
	describeNativeFinding,
	type FunctionLoadOutcome,
	findUndeclaredNativePackages,
	resolveEsbuildEntry,
	waitForFunctionLoad,
	zipFunctionBundle,
} from "@neon/config-runtime";
import type yargs from "yargs";
import { isNeonApiError, retryOnLock } from "../api.js";
import {
	type CustomDomain,
	deleteCustomDomain,
	listCustomDomains,
	registerCustomDomain,
} from "../custom_domains_api.js";
import { REDACTED_INVALID_VALUE } from "../errors.js";
import { templatesHelp } from "../functions/templates_help.js";
import {
	createDeployment,
	deleteFunction,
	getFunction,
	listFunctions,
	type NeonFunction,
	type NeonFunctionDeployment,
} from "../functions_api.js";
import { log } from "../log.js";
import type { BranchScopeProps } from "../types.js";
import { getCliName } from "../utils/cli_name.js";
import { branchIdFromProps, fillSingleProject } from "../utils/enrichers.js";
import { bundleEntry } from "../utils/esbuild.js";
import {
	FUNCTION_SLUG_HELP,
	FUNCTION_SLUG_PATTERN,
} from "../utils/function_slug.js";
import { zipBundle } from "../utils/zip.js";
import { writer } from "../writer.js";
import { ownFunctionFlags } from "./config_add_options.js";
import { DEPLOY_COMMANDS_EPILOGUE } from "./deploy_help.js";
import {
	handleNew,
	listTemplates,
	OWN_CODE,
	TEMPLATE_FLAGS,
} from "./functions_new.js";

const FUNCTION_FIELDS = [
	"slug",
	"name",
	"invocation_url",
	"created_at",
] as const;

const FUNCTIONS_LIST_LIMIT = 100;
const CUSTOM_DOMAINS_LIST_LIMIT = 100;

const CUSTOM_DOMAIN_FIELDS = [
	"domain",
	"entity_type",
	"entity_id",
	"cname_target",
] as const;

// Table columns for `functions list`. `status` (the current deployment's status) and `URL`
// are derived fields: the table writer reads flat fields only.
const LIST_TABLE_FIELDS = [
	"slug",
	"name",
	"status",
	"URL",
	"created_at",
] as const;

// Deploy emits the resolved deployment plus the function's invocation_url, so a
// successful `functions deploy` tells the user exactly where to call the function.
const DEPLOY_RESULT_FIELDS = [
	"id",
	"status",
	"invocation_url",
	"runtime",
	"memory_mib",
	"created_at",
] as const;

// Human tables only: the deployment id named as such and memory with its unit.
const DEPLOYMENT_TABLE_FIELDS = [
	"deployment_id",
	"status",
	"runtime",
	"memory",
	"created_at",
] as const;

const deploymentTableView = (dep: NeonFunctionDeployment) => ({
	deployment_id: dep.id,
	status: dep.status,
	runtime: dep.runtime,
	memory: `${dep.memory_mib} MiB`,
	created_at: dep.created_at,
});

const FUNCTION_TABLE_FIELDS = ["slug", "name", "URL", "created_at"] as const;

const ENV_VARIABLE_FIELDS = ["name", "type", "value"] as const;

// Deployments made before `secrets` and `config` existed return only `environment`;
// every name outside `config` is a write-only secret.
const envVariableRows = (dep: NeonFunctionDeployment | undefined) => {
	const config = dep?.config ?? {};
	const configNames = new Set(Object.keys(config));
	const names = new Set([
		...(dep?.environment ?? []),
		...(dep?.secrets ?? []),
		...configNames,
	]);
	return [...names]
		.sort()
		.map((name) =>
			configNames.has(name)
				? { name, type: "config", value: config[name] }
				: { name, type: "secret", value: "" },
		);
};

// In table mode a failed build's reason gets its own "Deployment error"
// section after the deployment table; json/yaml carry the raw `error` field.
const writeDeploymentErrorSection = (
	out: ReturnType<typeof writer>,
	dep: NeonFunctionDeployment,
) => {
	if (dep.status === "failed" && dep.error) {
		out.write(
			{ reason: dep.error },
			{ fields: ["reason"], title: "Deployment error" },
		);
	}
};

// Upper bound on --wait polling so the CLI never hangs (e.g. if our deployment
// never shows up as current_deployment). Overridable so tests can time out fast;
// defaults to 10 minutes in real use.
const POLL_TIMEOUT_MS =
	Number(process.env.NEON_FUNCTIONS_POLL_TIMEOUT_MS) || 600_000;

export const command = "functions";
export const describe = "Manage Neon Functions";
export const aliases = ["function"];
export const builder = (argv: yargs.Argv) =>
	argv
		.usage("$0 function <sub-command> [options]")
		.options({
			"project-id": {
				describe: "Project ID (default: .neon, else NEON_PROJECT_ID)",
				type: "string",
			},
			branch: {
				describe: "Branch ID or name",
				type: "string",
			},
		})
		.middleware(fillSingleProject as any)
		.command(
			["add [function]", "new"],
			"Add a function and declare it in neon.ts: an empty handler, a template, or your own code. `add` and `new` are the same command",
			async (yargs) => {
				const templates = await templatesHelp();
				if (templates) yargs.epilogue(templates);
				return yargs
					.strict()
					.conflicts(
						Object.fromEntries(
							OWN_CODE.map((flag) => [
								flag,
								["template", ...TEMPLATE_FLAGS],
							]),
						),
					)
					.positional("function", {
						describe:
							"Name of the function: 1-20 lowercase letters and digits. A terminal asks for it when omitted. With --template it defaults to the template ID without hyphens. A template that sets the names of its functions uses it for the directory only",
						type: "string",
					})
					.example(
						"$0 functions add hello",
						"A terminal asks: an empty handler, or a template",
					)
					.example(
						"$0 functions add hello --yes",
						"Creates the empty handler functions/hello.ts",
					)
					.example(
						"$0 functions add hello --template basic",
						"Installs the template basic as the function hello",
					)
					.example(
						"$0 functions add api --source ./api",
						"Declares your own file or project",
					)
					.options({
						"project-id": { hidden: true },
						branch: { hidden: true },
						template: {
							describe:
								"ID of the Function Registry template to install",
							type: "string",
							requiresArg: true,
						},
						...ownFunctionFlags,
						name: {
							describe:
								"Display name. Defaults to the title of the template, or else to the name of the function",
							type: "string",
						},
						operation: {
							describe:
								"With --template: operation to include (repeatable). A terminal asks when omitted. Default: the recommended ones",
							type: "string",
							array: true,
						},
						"all-operations": {
							describe:
								"With --template: include every operation. Conflicts with --operation.",
							type: "boolean",
						},
						yes: {
							alias: ["y", "default"],
							describe:
								"Answer every question with its default: an empty handler, the recommended operations, what the CLI finds in your --source, and yes to installing packages. Never overwrites a file. Implied in CI, without a terminal, and with -o json",
							type: "boolean",
						},
						dir: {
							describe:
								"With --template: destination directory (defaults to functions/<function> next to neon.ts)",
							type: "string",
						},
						force: {
							describe:
								"With --template: overwrite differing files and keep an existing neon.ts declaration",
							type: "boolean",
						},
						install: {
							describe:
								"Install the template's dependencies, plus @neon/config and @neon/env when neon.ts is created. A terminal asks. Default: yes; --no-install prints the command. A failed install exits with 1.",
							type: "boolean",
						},
						"add-to-config": {
							describe:
								"With --template: declare the function in neon.ts, creating it when missing. On by default; use --no-add-to-config to skip.",
							type: "boolean",
						},
						config: {
							describe:
								"Path to an existing neon.ts to edit (defaults to the neon.ts next to .neon, or in cwd without one; created there when missing)",
							type: "string",
						},
					});
			},
			(args) => handleNew(args as any),
		)
		.command("templates", "Browse Function Registry templates", (yargs) =>
			yargs.command(
				"list",
				"List function templates",
				(yargs) =>
					yargs.strict().options({
						"project-id": { hidden: true },
						branch: { hidden: true },
					}),
				(args) => listTemplates(args as any),
			),
		)
		.command(
			"deploy <slug>",
			"Deploy a function from a local directory",
			(yargs) =>
				yargs
					.positional("slug", {
						describe:
							"Function slug (1-20 lowercase letters and digits)",
						type: "string",
						demandOption: true,
					})
					.options({
						src: {
							describe:
								"Function source: a directory containing index.ts, index.js, or index.mjs (first file match is the entry), or a path to the entry file. For python314, a uv project directory (pyproject.toml and uv.lock). Defaults to the current directory",
							type: "string",
						},
						// Removed flags, kept hidden so old invocations fail loudly instead
						// of being silently ignored (the CLI has no .strictOptions()).
						path: {
							type: "string",
							hidden: true,
						},
						entry: {
							type: "string",
							hidden: true,
						},
						runtime: {
							describe:
								"Function runtime. Defaults to nodejs24; pass python314 for a Python function",
							type: "string",
							choices: ["nodejs24", "python314"],
						},
						entrypoint: {
							describe:
								"python314: the ASGI app as module:attr, such as mysite.asgi:application. Defaults to main:app",
							type: "string",
						},
						build: {
							describe:
								"python314: a shell command run in a copy of --src before packaging, such as Django's collectstatic. Without it there is no build",
							type: "string",
						},
						env: {
							describe:
								"Secret variable as KEY=VALUE (repeatable). Write-only: the value is never returned by the API",
							type: "string",
							array: true,
						},
						// Not --config: that names a neon.ts path on `neon deploy` and other commands.
						"config-var": {
							requiresArg: true,
							describe:
								"Config variable as KEY=VALUE (repeatable); KEY= deletes it. The value is readable through the API. To turn a secret into config, remove it with --env NAME= first, then set it with --config-var in a later deploy. Passing a config name to --env moves it to secrets",
							type: "string",
							array: true,
						},
						wait: {
							describe:
								"Wait until the deployment is built and loads. Use --no-wait to return once it is accepted",
							type: "boolean",
							default: true,
						},
						// Named `bundle` so yargs exposes `--no-bundle`, matching `--no-wait`.
						bundle: {
							describe:
								"Bundle --src with esbuild. Use --no-bundle to zip a prebuilt directory (root must contain index.mjs or index.js) or a file of that name.",
							type: "boolean",
							default: true,
						},
					})
					.example(
						"$0 functions deploy api --src ./api",
						"Deploy a Node function from its directory",
					)
					.example(
						"$0 functions deploy api --runtime python314 --src ./api --entrypoint main:app",
						"Deploy a Python function (a uv project) from its directory",
					)
					.epilogue(DEPLOY_COMMANDS_EPILOGUE),
			(args) => deploy(args as any),
		)
		.command(
			"list",
			"List functions on the branch",
			(yargs) => yargs,
			(args) => list(args as any),
		)
		.command(
			"get <slug>",
			"Show a function's details",
			(yargs) =>
				yargs
					.positional("slug", {
						describe: "Function slug",
						type: "string",
						demandOption: true,
					})
					.options({
						"list-env-variables": {
							describe:
								"List the environment variables of the active deployment with their type (secret or config) and, for config, their value",
							type: "boolean",
							alias: "E",
							default: false,
						},
					}),
			(args) => get(args as any),
		)
		.command(
			"delete <slug>",
			"Delete a function on the branch",
			(yargs) =>
				yargs.positional("slug", {
					describe: "Function slug",
					type: "string",
					demandOption: true,
				}),
			(args) => deleteFn(args as any),
		)
		.command(
			["domains", "domain"],
			"Manage custom domains on the branch",
			(yargs) =>
				yargs
					.command(
						"list",
						"List custom domains on the branch",
						(yargs) => yargs,
						(args) => listDomains(args as any),
					)
					.command(
						"register <domain>",
						"Point a domain you already own at a function on the branch",
						(yargs) =>
							yargs
								.positional("domain", {
									describe:
										"Domain you already own (for example docs.example.com)",
									type: "string",
									demandOption: true,
								})
								.options({
									slug: {
										describe:
											"Function slug this domain should point at",
										type: "string",
										demandOption: true,
									},
								}),
						(args) => registerDomain(args as any),
					)
					.command(
						"delete <domain>",
						"Delete a custom domain from the branch",
						(yargs) =>
							yargs.positional("domain", {
								describe: "Custom domain",
								type: "string",
								demandOption: true,
							}),
						(args) => deleteDomain(args as any),
					),
		);

export const handler = (args: yargs.Argv) => {
	return args;
};

type DeployProps = BranchScopeProps & {
	slug: string;
	src?: string;
	path?: string;
	entry?: string;
	runtime?: string;
	entrypoint?: string;
	/** `false` from --no-build, which is the same as leaving --build out. */
	build?: string | false;
	env?: string[];
	configVar?: string[];
	wait: boolean;
	bundle: boolean;
	contextFile?: string;
};

const parseKeyValues = (
	flag: string,
	entries: ReadonlyArray<string | boolean> | undefined,
): Record<string, string> | undefined => {
	if (!entries || entries.length === 0) return undefined;
	const map: Record<string, string> = {};
	for (const entry of entries) {
		// yargs turns `--no-env` / `--no-config-var` into `[false]`.
		if (typeof entry !== "string") {
			throw new Error(
				`${flag} takes KEY=VALUE and has no --no- form. To delete a variable, pass ${flag} KEY= with nothing after the =.`,
			);
		}
		const eq = entry.indexOf("=");
		if (eq <= 0) {
			throw new Error(
				`Invalid ${flag} value ${REDACTED_INVALID_VALUE}. Expected KEY=VALUE.`,
			);
		}
		map[entry.slice(0, eq)] = entry.slice(eq + 1);
	}
	return map;
};

/**
 * What a python314 function is packaged from: `--src`, `--entrypoint`, `--build`, `--env`
 * and `--config-var`, and nothing else. Like the Node path, `neon functions deploy` never reads
 * neon.ts; `neon deploy` is the command that deploys what neon.ts declares. The app is
 * never searched for: without `--entrypoint` it is `main:app`, as in neon.ts. Only checks,
 * so it runs before anything reaches the network.
 */
const pythonDeployOptions = async (props: DeployProps) => {
	if (!props.bundle) {
		throw new Error(
			"--no-bundle is for Node functions: the CLI always packages a python314 function itself.",
		);
	}
	if (props.entrypoint !== undefined) {
		const { entrypointProblem } = await import(
			"../functions/entrypoint.js"
		);
		const problem = entrypointProblem(props.entrypoint);
		if (problem) throw new Error(`--entrypoint ${problem}`);
	}
	const source = props.src ?? ".";
	if (statSync(source, { throwIfNoEntry: false })?.isDirectory() !== true) {
		throw new Error(
			`A python314 function deploys from its project directory, and ${source} isn't a directory.`,
		);
	}
	const build = typeof props.build === "string" ? props.build : undefined;
	return {
		slug: props.slug,
		source,
		entrypoint: props.entrypoint ?? DEFAULT_PYTHON_ENTRYPOINT,
		...(build ? { build } : {}),
		// What the function's environment will hold: its secrets and config variables.
		env: {
			...parseKeyValues("--config-var", props.configVar),
			...parseKeyValues("--env", props.env),
		},
		// A --context-file inside the function's directory isn't part of the function.
		...(props.contextFile ? { exclude: [resolve(props.contextFile)] } : {}),
	};
};

const statusHint = (slug: string, projectId: string, branchId: string) =>
	`Check status with: ${getCliName()} function get ${slug} --project-id ${projectId} --branch ${branchId}`;

// Emit the resolved deployment together with the function's invocation_url, so the
// deploy output shows where the function is reachable (not just the deployment id).
const emitDeployResult = (
	props: DeployProps,
	deployment: NeonFunctionDeployment,
	fn: NeonFunction | undefined,
) => {
	if (props.output === "json" || props.output === "yaml") {
		writer(props)
			.write(
				{ ...deployment, invocation_url: fn?.invocation_url },
				{ fields: DEPLOY_RESULT_FIELDS },
			)
			.end();
		return;
	}
	const out = writer(props).write(
		{ URL: fn?.invocation_url, ...deploymentTableView(deployment) },
		{
			fields: ["URL", ...DEPLOYMENT_TABLE_FIELDS],
			title: `Function ${props.slug}`,
		},
	);
	writeDeploymentErrorSection(out, deployment);
	out.end();
};

// A poll error worth retrying: a network error (no HTTP response), a 5xx, or a
// 404 from eventual consistency. Anything else (e.g. 401/403) is surfaced.
const isTransient = (err: unknown): boolean =>
	isNeonApiError(err) &&
	(err.status === undefined || err.status === 404 || err.status >= 500);

/** Waits until it is known whether the built deployment `deploymentId` loads. */
const waitForLoad = (
	props: DeployProps,
	branchId: string,
	invocationUrl: string,
	deploymentId: number,
): Promise<FunctionLoadOutcome> =>
	waitForFunctionLoad({
		deploymentId,
		load: () => checkFunctionLoad(invocationUrl),
		readDeployment: async () => {
			try {
				const fn = await getFunction(
					props.apiClient,
					props.projectId,
					branchId,
					props.slug,
				);
				return fn.current_deployment;
			} catch (err: unknown) {
				if (isTransient(err)) return undefined;
				throw err;
			}
		},
	});

const isFile = (path: string): boolean =>
	statSync(path, { throwIfNoEntry: false })?.isFile() === true;

// A directory with no Node entry file, but a pyproject.toml or main.py.
const looksLikePythonProject = (src: string): boolean =>
	statSync(src, { throwIfNoEntry: false })?.isDirectory() === true &&
	!FUNCTION_SOURCE_ENTRIES.some((name) => isFile(join(src, name))) &&
	["pyproject.toml", "main.py"].some((name) => isFile(join(src, name)));

// --runtime defaults to nodejs24, and nothing switches to Python by itself. So when the Node
// entry lookup fails on what looks like a Python project, its error says how to deploy one.
const withPythonProjectHint = async <T>(
	src: string,
	lookup: () => Promise<T>,
): Promise<T> => {
	try {
		return await lookup();
	} catch (err) {
		if (isPlatformError(err) && looksLikePythonProject(src)) {
			throw new PlatformError(
				err.code,
				`${err.message} This looks like a Python project. Pass --runtime python314 ` +
					`(and --entrypoint if the app isn't ${DEFAULT_PYTHON_ENTRYPOINT}).`,
				{ cause: err, details: { ...err.details } },
			);
		}
		throw err;
	}
};

const deploy = async (props: DeployProps) => {
	if (props.path !== undefined || props.entry !== undefined) {
		throw new Error(
			"--path and --entry were removed. Use --src <dir>; the entry point " +
				`is discovered as ${FUNCTION_SOURCE_ENTRIES.join(", ")} in that directory.`,
		);
	}
	// Defaults do not count as deploy options; explicit `--no-bundle` does. Nothing comes
	// from neon.ts: `neon deploy` is the command that deploys what it declares.
	const hasOption =
		props.src !== undefined ||
		props.env !== undefined ||
		props.configVar !== undefined ||
		props.runtime !== undefined ||
		props.entrypoint !== undefined ||
		props.build !== undefined ||
		props.bundle === false;
	if (!hasOption) {
		throw new Error(
			"Provide at least one option to deploy, e.g. --src, --env, or --no-bundle. " +
				`See: ${getCliName()} function deploy --help.`,
		);
	}

	// Cheap, offline validation first - fail before any network round-trip.
	if (!FUNCTION_SLUG_PATTERN.test(props.slug)) {
		throw new Error(
			`Invalid function slug "${props.slug}". ${FUNCTION_SLUG_HELP}`,
		);
	}

	// A blank --build (or a bare one) would silently deploy without a build.
	// --no-build arrives as false and means no build.
	if (typeof props.build === "string" && props.build.trim() === "") {
		throw new Error(
			'--build needs a command, such as --build "python manage.py collectstatic --noinput". Leave it out for no build.',
		);
	}
	const runtime = props.runtime ?? "nodejs24";
	if (
		runtime !== "python314" &&
		(props.entrypoint !== undefined || props.build !== undefined)
	) {
		throw new Error(
			"--entrypoint and --build are for Python functions. Add --runtime python314.",
		);
	}
	const secrets = parseKeyValues("--env", props.env);
	const config = parseKeyValues("--config-var", props.configVar);
	const secretNames = new Set(Object.keys(secrets ?? {}));
	if (Object.keys(config ?? {}).some((name) => secretNames.has(name))) {
		throw new Error(
			"A variable name is given to both --env and --config-var. Pass each name to one flag only.",
		);
	}
	const src = props.src ?? ".";
	if (
		runtime !== "python314" &&
		statSync(src, { throwIfNoEntry: false }) === undefined
	) {
		throw new Error(`--src path not found: ${src}.`);
	}

	const python =
		runtime === "python314" ? await pythonDeployOptions(props) : undefined;

	// The branch, and the function's current deployment, which later polling compares
	// against. A missing function (404) or no deployment yet leaves `before` undefined.
	// A deploy that would change the function's runtime is refused here.
	const readExisting = async () => {
		const branchId = await branchIdFromProps(props);
		let before: number | undefined;
		try {
			const fn = await getFunction(
				props.apiClient,
				props.projectId,
				branchId,
				props.slug,
			);
			before = fn.current_deployment?.id;
			// A function keeps the runtime it was first deployed with.
			const deployed =
				fn.active_deployment?.runtime ?? fn.current_deployment?.runtime;
			if (deployed !== undefined && deployed !== runtime) {
				throw new Error(
					`Function "${props.slug}" is deployed as ${deployed}, and a function's runtime can't change, so it can't be deployed as ${runtime}. ` +
						`To deploy it again, pass --runtime ${deployed}. For ${runtime} code, deploy a new function with another slug.`,
				);
			}
		} catch (err: unknown) {
			if (!(isNeonApiError(err) && err.status === 404)) throw err;
		}
		return { branchId, before };
	};
	// Packaging a Python function can take minutes, so it is checked against the API first.
	// A Node bundle is quick and local, and its errors come before any network round-trip.
	if (python) await readExisting();

	let zip: Uint8Array;
	if (python) {
		const { packagePythonFunction } = await import(
			"../functions/python_bundle.js"
		);
		zip = await packagePythonFunction(python);
	} else if (!props.bundle) {
		zip = await zipFunctionBundle(
			props.slug,
			await withPythonProjectHint(src, () =>
				bundleAsIs(
					{
						slug: props.slug,
						name: props.slug,
						source: src,
						env: {},
						runtime: "nodejs24",
						bundler: "none",
					},
					{ via: "no-bundle" },
				),
			),
		);
	} else {
		const source = await withPythonProjectHint(src, () =>
			resolveEsbuildEntry(src),
		);
		const bundled = await bundleEntry(source);
		for (const warning of bundled.warnings) log.warning(warning);
		// `--src` bypasses `neon.ts`, so native packages cannot be declared here.
		for (const finding of findUndeclaredNativePackages({
			metafile: bundled.metafile,
			declared: [],
			projectDir: dirname(source),
		})) {
			log.warning(describeNativeFinding(props.slug, finding));
		}
		zip = zipBundle(bundled.files);
	}
	// Read again after a Python package, which can take minutes: a deployment made meanwhile
	// mustn't be taken for this one when polling.
	const { branchId, before } = await readExisting();
	await retryOnLock(() =>
		createDeployment(
			props.apiClient,
			props.projectId,
			branchId,
			props.slug,
			{
				zip,
				runtime,
				environment: secrets && JSON.stringify(secrets),
				config: config && JSON.stringify(config),
			},
		),
	);
	log.info(`Function deployment triggered for function ${props.slug}.`);

	// Best-effort interrupt: a Ctrl-C lands at the next poll boundary. (No
	// automated test; mirrors the resolution branches below, verified manually.)
	let interrupted = false;
	const onSignal = () => {
		interrupted = true;
	};
	process.once("SIGINT", onSignal);
	process.once("SIGTERM", onSignal);

	// Poll until a NEW version appears (id greater than the snapshot, or
	// any version if there was none). --no-wait stops there; --wait stops at a
	// terminal status. Bounded by POLL_TIMEOUT_MS so it never hangs.
	let resolved: NeonFunctionDeployment | undefined;
	// The function carries the invocation_url; keep the whole record (not just its
	// current_deployment) so we can surface that URL on success.
	let resolvedFn: NeonFunction | undefined;
	const deadline = Date.now() + POLL_TIMEOUT_MS;
	let attempt = 0;
	try {
		while (!interrupted && Date.now() < deadline) {
			await new Promise((r) =>
				setTimeout(r, deploymentPollDelay(attempt)),
			);
			attempt += 1;
			if (interrupted) break;
			// The deploy already succeeded server-side; tolerate transient poll
			// failures and retry on the next interval. Surface anything else.
			let fn: NeonFunction | undefined;
			try {
				fn = await getFunction(
					props.apiClient,
					props.projectId,
					branchId,
					props.slug,
				);
			} catch (err: unknown) {
				if (isTransient(err)) continue;
				throw err;
			}
			const dep = fn.current_deployment;
			const isNew =
				dep !== undefined && (before === undefined || dep.id > before);
			if (isNew && dep) {
				resolved = dep;
				resolvedFn = fn;
				if (!props.wait) break;
				if (dep.status === "completed" || dep.status === "failed")
					break;
			}
		}
	} finally {
		process.removeListener("SIGINT", onSignal);
		process.removeListener("SIGTERM", onSignal);
	}

	if (interrupted) {
		log.info(statusHint(props.slug, props.projectId, branchId));
		if (resolved) emitDeployResult(props, resolved, resolvedFn);
		return;
	}

	if (resolved === undefined) {
		log.info(statusHint(props.slug, props.projectId, branchId));
		throw new Error(
			`Timed out waiting for the deployment of ${props.slug} to start. It may still be in progress.`,
		);
	}

	// `completed` says that the code was built. Whether it also loads, Neon finds out later.
	// Without a URL there is nothing to ask.
	let load: FunctionLoadOutcome = { kind: "loaded" };
	if (
		props.wait &&
		resolved.status === "completed" &&
		resolvedFn?.invocation_url
	) {
		load = await waitForLoad(
			props,
			branchId,
			resolvedFn.invocation_url,
			resolved.id,
		);
		if (load.kind === "failed") {
			// Neon can leave a deployment that doesn't load at `completed`, and a script
			// that reads the status has to see the failure.
			resolved = { ...resolved, status: "failed", error: load.error };
		}
	}

	emitDeployResult(props, resolved, resolvedFn);

	if (!props.wait) {
		log.info(statusHint(props.slug, props.projectId, branchId));
		return;
	}
	const name = `Function deployment ${props.slug}/${resolved.id}`;
	if (resolved.status === "failed") {
		throw new Error(
			`${name} failed${resolved.error ? `: ${resolved.error}` : "."}\n` +
				"Fix it and deploy again. If it works locally, pass every variable it reads with --env or --config-var.",
		);
	}
	if (load.kind === "superseded") {
		throw new Error(
			`${name} was replaced by deployment ${load.currentId} before it was known whether it loads.`,
		);
	}
	if (load.kind === "unknown") {
		log.warning(
			`${name} completed, but whether it loads is unknown: ${load.reason}. Call it to find out. ` +
				statusHint(props.slug, props.projectId, branchId),
		);
		return;
	}
	if (resolved.status === "completed") {
		// The table already shows the completed status.
		if (props.output === "json" || props.output === "yaml") {
			log.info(`${name} completed.`);
		}
		return;
	}

	// --wait, new version appeared but the deadline hit before it finished.
	log.info(statusHint(props.slug, props.projectId, branchId));
	throw new Error(
		`Timed out waiting for function deployment ${props.slug}/${resolved.id} to finish. It may still be building.`,
	);
};

const get = async (
	props: BranchScopeProps & { slug: string; listEnvVariables: boolean },
) => {
	const branchId = await branchIdFromProps(props);
	const fn = await getFunction(
		props.apiClient,
		props.projectId,
		branchId,
		props.slug,
	);

	if (props.output === "json" || props.output === "yaml") {
		writer(props).end(fn, { fields: FUNCTION_FIELDS });
		return;
	}

	const out = writer(props).write(
		{ ...fn, URL: fn.invocation_url },
		{ fields: FUNCTION_TABLE_FIELDS, title: "Function" },
	);
	const current = fn.current_deployment;
	const active = fn.active_deployment;
	if (current && active && current.id === active.id) {
		out.write(deploymentTableView(current), {
			fields: DEPLOYMENT_TABLE_FIELDS,
			title: "Deployment (current, active)",
		});
		writeDeploymentErrorSection(out, current);
	} else {
		if (current) {
			out.write(deploymentTableView(current), {
				fields: DEPLOYMENT_TABLE_FIELDS,
				title: "Current deployment",
			});
			// The failure reason is shown only for the current deployment;
			// the active one completed successfully by definition.
			writeDeploymentErrorSection(out, current);
		}
		if (active) {
			out.write(deploymentTableView(active), {
				fields: DEPLOYMENT_TABLE_FIELDS,
				title: "Active deployment",
			});
		}
	}
	if (props.listEnvVariables) {
		out.write(envVariableRows(fn.active_deployment), {
			fields: ENV_VARIABLE_FIELDS,
			title: "Environment",
			emptyMessage: "No environment variables on the active deployment.",
		});
	}
	out.end();
};

const deleteFn = async (props: BranchScopeProps & { slug: string }) => {
	const branchId = await branchIdFromProps(props);
	try {
		await retryOnLock(() =>
			deleteFunction(
				props.apiClient,
				props.projectId,
				branchId,
				props.slug,
			),
		);
	} catch (err: unknown) {
		if (isNeonApiError(err) && err.status === 404) {
			throw new Error(
				`Function "${props.slug}" not found on branch ${branchId}.`,
			);
		}
		throw err;
	}
	log.info(`Function ${props.slug} deleted from branch ${branchId}`);
};

const list = async (props: BranchScopeProps) => {
	const branchId = await branchIdFromProps(props);
	const functions: NeonFunction[] = [];
	let cursor: string | undefined;
	for (;;) {
		const page = await listFunctions(
			props.apiClient,
			props.projectId,
			branchId,
			{ cursor, limit: FUNCTIONS_LIST_LIMIT },
		);
		functions.push(...page.functions);
		log.debug(
			"Got %d functions, next cursor: %s",
			page.functions.length,
			page.next,
		);
		// A server echoing the same cursor would loop forever; treat it as
		// the end of the list.
		if (!page.next || page.next === cursor) break;
		cursor = page.next;
	}

	if (props.output === "json" || props.output === "yaml") {
		writer(props).end(functions, { fields: FUNCTION_FIELDS });
		return;
	}

	writer(props).end(
		functions.map((fn) => ({
			...fn,
			status: fn.current_deployment?.status ?? "",
			URL: fn.invocation_url,
		})),
		{
			fields: LIST_TABLE_FIELDS,
			emptyMessage: "No functions found on this branch.",
		},
	);
};

const listDomains = async (props: BranchScopeProps) => {
	const branchId = await branchIdFromProps(props);
	const domains: CustomDomain[] = [];
	let cursor: string | undefined;
	for (;;) {
		const page = await listCustomDomains(
			props.apiClient,
			props.projectId,
			branchId,
			{ cursor, limit: CUSTOM_DOMAINS_LIST_LIMIT },
		);
		domains.push(...page.custom_domains);
		if (!page.next || page.next === cursor) break;
		cursor = page.next;
	}

	writer(props).end(domains, {
		fields: CUSTOM_DOMAIN_FIELDS,
		emptyMessage: "No custom domains found on this branch.",
	});
};

const registerDomain = async (
	props: BranchScopeProps & {
		domain: string;
		slug: string;
	},
) => {
	if (!FUNCTION_SLUG_PATTERN.test(props.slug)) {
		throw new Error(
			`Invalid function slug "${props.slug}". ${FUNCTION_SLUG_HELP}`,
		);
	}
	const branchId = await branchIdFromProps(props);
	const registered = await retryOnLock(() =>
		registerCustomDomain(props.apiClient, props.projectId, branchId, {
			domain: props.domain,
			entity_type: "function",
			entity_id: props.slug,
		}),
	);
	writer(props).end(registered, { fields: CUSTOM_DOMAIN_FIELDS });
	if (registered.cname_target) {
		log.info(`CNAME ${registered.domain} to ${registered.cname_target}`);
	} else {
		log.info(
			`No CNAME target for ${registered.domain}; this region has no custom-domains front door.`,
		);
	}
};

const deleteDomain = async (props: BranchScopeProps & { domain: string }) => {
	const branchId = await branchIdFromProps(props);
	try {
		await retryOnLock(() =>
			deleteCustomDomain(
				props.apiClient,
				props.projectId,
				branchId,
				props.domain,
			),
		);
	} catch (err: unknown) {
		if (isNeonApiError(err) && err.status === 404) {
			throw new Error(
				`Custom domain "${props.domain}" not found on branch ${branchId}.`,
			);
		}
		throw err;
	}
	log.info(`Custom domain ${props.domain} deleted from branch ${branchId}`);
};
