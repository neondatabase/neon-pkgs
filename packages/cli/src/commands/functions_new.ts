import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { ensureCliUv } from "@neon/config-runtime";
import prompts from "prompts";
import { recordScaffoldedTemplate } from "../analytics.js";
import { classify, isCodeAt } from "../config_source.js";
import { canPrompt, experimentalEnabled } from "../env.js";
import { resolveEnvFilePath } from "../env_file.js";
import { didYouMean, REDACTED_INVALID_VALUE } from "../errors.js";
import {
	type FunctionTemplateOperation,
	type RegistryIndexEntry,
	recommendedOperations,
	type TemplateLayout,
} from "../functions/registry.js";
import {
	collidingFiles,
	describeEdit,
	installedConfigVersion,
	operationsFromFlags,
	planConfigRegistration,
	planEnvExample,
	planScaffold,
	pythonFunctionsConfigProblem,
	type ScaffoldFunction,
	supportsDeclaredEnv,
	templateConfigEdits,
	writeScaffold,
} from "../functions/scaffold.js";
import {
	describeRegistrySources,
	openRegistry,
	openViteRegistry,
	type Registry,
} from "../functions/source.js";
import {
	formatInitDone,
	type InitDoneRow,
	printInitDone,
} from "../init/chrome.js";
import { log } from "../log.js";
import { projectConfigPath, projectDir } from "../project.js";
import type { BranchScopeProps } from "../types.js";
import { getCliName } from "../utils/cli_name.js";
import {
	deriveFunctionSlug,
	FUNCTION_SLUG_PATTERN,
} from "../utils/function_slug.js";
import {
	dependsOn,
	formatScriptCommand,
	installArgs,
	type PackageManager,
	resolvePackageManager,
	runCommandWithDetail,
	undeclaredPackages,
} from "../utils/package_manager.js";
import { writer } from "../writer.js";
import {
	commandFrom,
	ensureConfigPackages,
	installCommandFrom,
	missingDependencies,
} from "./config.js";
import { displayPath } from "./env_output.js";

const TEMPLATE_FIELDS = ["id", "title", "provider", "description"] as const;

const NEW_FUNCTION_FIELDS = [
	"template",
	"runtime",
	"layout",
	"operations",
	"routes",
	"functions",
	"directory",
	"config",
	"dependencies",
	"installed",
	"environment",
	"env_example",
	"next_steps",
] as const;

export type OutputProps = Pick<BranchScopeProps, "output">;

export type ScaffoldFromTemplateOptions = {
	template: string;
	slug?: string;
	operations?: string[];
	allOperations?: boolean;
	dir?: string;
	force?: boolean;
	install?: boolean;
	addToConfig?: boolean;
	config?: string;
	contextFile?: string;
	cwd?: string;
	registry?: Registry;
	interactive: boolean;
	run?: typeof runCommandWithDetail;
	/** Set by `functions add --template`, which never overwrites a file and has fewer flags. */
	add?: {
		/** A `@neon/vite` project, which has its own commands to run and deploy. */
		vite: boolean;
	};
};

export type ScaffoldedFunction = Pick<
	ScaffoldFunction,
	"slug" | "name" | "operation"
> & { source: string };

export type ScaffoldFromTemplateResult =
	| { cancelled: true }
	| {
			cancelled: false;
			template: string;
			title: string;
			provider: string;
			/** `python314` for a Python template, whose install step is `uv lock`. */
			runtime: "nodejs24" | "python314";
			layout: TemplateLayout;
			operations: string[];
			routes?: string[];
			functions: ScaffoldedFunction[];
			directory: string;
			config?: {
				path: string;
				action: "created" | "updated";
				changes: string[];
			};
			dependencies: string[];
			packages: string[];
			packageManager: PackageManager;
			installed: boolean;
			install: "installed" | "failed" | "skipped";
			environment: string[];
			envExample?: { path: string; added: string[] };
			nextSteps: string[];
			next: string[];
	  };

export type NewFunctionProps = OutputProps &
	Omit<
		ScaffoldFromTemplateOptions,
		| "template"
		| "operations"
		| "cwd"
		| "registry"
		| "interactive"
		| "run"
		| "add"
	> & {
		template?: string;
		operation?: string[];
		yes?: boolean;
	};

export const structured = (props: OutputProps) =>
	props.output === "json" || props.output === "yaml";

const providerOf = (item: { provider?: string }): string =>
	item.provider ?? "Neon";

const writeTemplates = (
	props: OutputProps,
	entries: readonly RegistryIndexEntry[],
) =>
	writer(props).end(
		entries.map((entry) => ({
			id: entry.id,
			title: entry.title,
			provider: providerOf(entry),
			description: entry.description,
		})),
		{
			fields: TEMPLATE_FIELDS,
			emptyMessage: "No function templates found.",
		},
	);

/** `own` has the versions for a `@neon/vite` project, which replace the plain ones. */
export const templateEntries = (
	registry: Registry,
	own: Registry | undefined,
): RegistryIndexEntry[] => {
	const ids = new Set(own?.entries.map((entry) => entry.id));
	return [
		...(own?.entries ?? []),
		...registry.entries.filter((entry) => !ids.has(entry.id)),
	];
};

export const listTemplates = async (
	props: OutputProps & { contextFile?: string },
): Promise<void> => {
	const location = {
		cwd: process.cwd(),
		...(props.contextFile ? { contextFile: props.contextFile } : {}),
	};
	const configPath = projectConfigPath(location);
	const root = configPath ? dirname(configPath) : projectDir(location);
	const [registry, own] = await Promise.all([
		openRegistry(),
		experimentalEnabled() && dependsOn(root, "@neon/vite")
			? openViteRegistry()
			: undefined,
	]);
	writeTemplates(props, templateEntries(registry, own));
};

const unknownTemplate = (id: string, registry: Registry): Error => {
	const ids = registry.entries.map((entry) => entry.id);
	return new Error(
		`Unknown function template ${REDACTED_INVALID_VALUE} in ${describeRegistrySources(registry.sources)}.${didYouMean([id], ids)} Available templates: ${ids.join(", ")}.`,
	);
};

const pickOperations = async (
	operations: readonly FunctionTemplateOperation[],
	provider: string,
): Promise<FunctionTemplateOperation[] | undefined> => {
	const answer = await prompts({
		type: "multiselect",
		name: "value",
		message: `Which ${provider} operations should this function expose?`,
		hint: "Space to toggle. Enter to confirm.",
		choices: operations.map((operation) => ({
			title: operation.id,
			description: operation.description,
			value: operation.id,
			selected: operation.recommended,
		})),
		min: 1,
		instructions: false,
	});
	if (!Array.isArray(answer.value)) return undefined;
	const chosen = new Set<string>(answer.value);
	return operations.filter((operation) => chosen.has(operation.id));
};

const confirm = async (message: string, initial: boolean) => {
	const answer = await prompts({
		type: "confirm",
		name: "value",
		message,
		initial,
	});
	return answer.value as boolean | undefined;
};

/** `uv lock` in a scaffolded Python project, with the CLI's pinned uv. */
const lockPythonProject = async (
	dir: string,
	run: typeof runCommandWithDetail = runCommandWithDetail,
): Promise<boolean> => {
	let uv: string;
	try {
		uv = await ensureCliUv({
			uvOverride: process.env.NEON_UV,
			onDownload: () =>
				log.info(
					"Downloading uv to lock the project. This happens once per machine.",
				),
		});
	} catch (error) {
		log.warning(
			"%s",
			error instanceof Error ? error.message : String(error),
		);
		return false;
	}
	// uv is a native executable, and cmd.exe would split a path with a space in it.
	return (await run(uv, ["lock"], dir, undefined, { shell: false })).ok;
};

export const assertSlug = (slug: string | undefined): void => {
	if (slug === undefined || FUNCTION_SLUG_PATTERN.test(slug)) return;
	const suggestion = deriveFunctionSlug(slug);
	throw new Error(
		`"${slug}" is not a valid function slug: use 1-20 lowercase letters and digits, no hyphens.` +
			(suggestion ? ` Try "${suggestion}".` : ""),
	);
};

/** The variables that the code of a `neon.ts` reads as `process.env.NAME`. */
const environmentRead = (source: string): Set<string> => {
	const kinds = classify(source);
	return new Set(
		[...source.matchAll(/\bprocess\.env\.(\w+)/g)].flatMap((match) =>
			isCodeAt(kinds, match.index) && match[1] ? [match[1]] : [],
		),
	);
};

export const scaffoldFromTemplate = async (
	options: ScaffoldFromTemplateOptions,
): Promise<ScaffoldFromTemplateResult> => {
	assertSlug(options.slug);
	const registry = options.registry ?? (await openRegistry());
	const entry = registry.entries.find(({ id }) => id === options.template);
	if (!entry) throw unknownTemplate(options.template, registry);

	const cwd = options.cwd ?? process.cwd();
	const { interactive } = options;
	const loaded = await registry.load(entry);
	const { template } = loaded;
	const provider = providerOf(template);

	let operations: FunctionTemplateOperation[] =
		operationsFromFlags(template, {
			operations: options.operations,
			allOperations: options.allOperations,
		}) ?? recommendedOperations(template.operations ?? []);
	if (
		interactive &&
		options.operations === undefined &&
		options.allOperations === undefined &&
		(template.operations?.length ?? 0) > 1
	) {
		const picked = await pickOperations(
			template.operations ?? [],
			provider,
		);
		if (picked === undefined) return { cancelled: true };
		operations = picked;
	}

	const slug = options.slug ?? deriveFunctionSlug(template.id);
	const plan = planScaffold(loaded, operations, slug);
	const edits = templateConfigEdits(plan.needs);

	const location = {
		cwd,
		...(options.contextFile ? { contextFile: options.contextFile } : {}),
	};
	const configPath = options.config
		? resolve(cwd, options.config)
		: (projectConfigPath(location) ??
			join(projectDir(location), "neon.ts"));
	const projectRoot = dirname(configPath);
	const targetDir = options.dir
		? resolve(cwd, options.dir)
		: join(projectRoot, "functions", slug);
	const directory = displayPath(targetDir, cwd);

	const collisions = collidingFiles(targetDir, plan.files);
	if (collisions.length > 0 && options.force !== true) {
		const list = collisions.join(", ");
		if (options.add) {
			throw new Error(
				`${directory} already has different ${list}. Nothing was changed. Pass another slug.`,
			);
		}
		if (!interactive || options.force === false) {
			throw new Error(
				`${directory} already has different ${list}. Pass --force to overwrite, or --dir to scaffold elsewhere.`,
			);
		}
		const overwrite = await confirm(
			`${directory} already has different ${list}. Overwrite?`,
			false,
		);
		if (overwrite !== true) return { cancelled: true };
	}

	const register = options.addToConfig !== false;
	const configVersion = installedConfigVersion(projectRoot);
	if (register && template.python) {
		const problem = pythonFunctionsConfigProblem(projectRoot);
		if (problem) {
			throw new Error(
				options.add
					? problem
					: `${problem} Or pass --no-add-to-config.`,
			);
		}
	}
	const envForm = supportsDeclaredEnv(configVersion)
		? "declaration"
		: "process-env";
	const registration = register
		? planConfigRegistration(
				configPath,
				targetDir,
				plan.functions,
				edits,
				envForm,
			)
		: undefined;
	if (
		registration &&
		registration.alreadyDeclared.length > 0 &&
		!options.force
	) {
		const declared = `${displayPath(configPath, cwd)} already declares ${registration.alreadyDeclared.join(", ")}.`;
		if (options.add) {
			throw new Error(
				plan.layout === "separate"
					? `${declared} The template sets these slugs. Nothing was changed.`
					: `${declared} Nothing was changed. Pass another slug.`,
			);
		}
		throw new Error(
			plan.layout === "separate"
				? `${declared} The template sets these slugs, so --slug cannot change them. Remove them from neon.ts, pass --force to keep the declarations and overwrite the files, or pass --no-add-to-config.`
				: `${declared} Pass --slug to pick another one, --force to keep the declaration and overwrite the files, or --no-add-to-config.`,
		);
	}

	// The project sets what its neon.ts reads already, such as the address of the app.
	const known =
		options.add?.vite && existsSync(configPath)
			? environmentRead(readFileSync(configPath, "utf8"))
			: new Set<string>();
	const toSet = template.environment.filter(({ name }) => !known.has(name));
	const envExample = planEnvExample(projectRoot, toSet);
	if (
		registration?.source !== undefined &&
		envForm === "process-env" &&
		template.environment.length > 0
	) {
		log.warning(
			"@neon/config %s predates { value, required } Function env declarations, so neon.ts reads each variable as process.env.X!. Upgrade to @neon/config 1.13.0 or later to declare them.",
			configVersion,
		);
	}

	writeScaffold(
		targetDir,
		options.add
			? plan.files.filter(
					({ path }) => !existsSync(join(targetDir, path)),
				)
			: plan.files,
	);
	if (registration?.source !== undefined) {
		writeFileSync(configPath, registration.source);
	}
	if (envExample.contents !== undefined) {
		writeFileSync(envExample.path, envExample.contents);
	}
	// The app already runs on its own versions, and an exact pin would replace them.
	const dependencies = options.add?.vite
		? undeclaredPackages(projectRoot, template.dependencies)
		: template.dependencies;
	const pm = resolvePackageManager(projectRoot);
	const installHint = (packages: readonly string[], exact = false) =>
		installCommandFrom(projectRoot, pm, packages, { exact });
	// The CLI loads neon.ts with its own @neon/config, so a Python function needs no npm
	// packages; its install step is locking the project with uv.
	const configPackages =
		registration?.created && !template.python
			? missingDependencies(projectRoot)
			: [];
	const packages = [...configPackages, ...dependencies];
	let install = options.install === true;
	if (options.install === undefined && interactive) {
		if (template.python) {
			install =
				(await confirm(
					`Lock its dependencies with uv (\`uv lock\` in ${directory})?`,
					true,
				)) === true;
		} else if (packages.length > 0) {
			install =
				(await confirm(
					`Install ${packages.join(", ")} with ${pm}?`,
					true,
				)) === true;
		}
	}
	if (configPackages.length > 0) {
		await ensureConfigPackages(projectRoot, {
			install,
			packageManager: pm,
			...(options.run ? { run: options.run } : {}),
			silent: true,
		});
	}
	let installed = false;
	const lockHint = `uv lock --directory ${directory}`;
	if (install && template.python) {
		installed = await lockPythonProject(targetDir, options.run);
		if (!installed) {
			log.warning(
				"Could not lock the project. Run by hand: `%s`",
				lockHint,
			);
		}
	}
	if (install && dependencies.length > 0) {
		installed = (
			await (options.run ?? runCommandWithDetail)(
				pm,
				installArgs(pm, dependencies, {
					exact: true,
					dir: projectRoot,
				}),
				projectRoot,
			)
		).ok;
		if (!installed) {
			log.warning(
				"Could not install %s. Run by hand: `%s`",
				dependencies.join(", "),
				installHint(dependencies, true),
			);
		}
	}

	const cli = getCliName();
	// The plugin serves the functions of the closest neon.ts, so not those of --config.
	const ownDev =
		experimentalEnabled() &&
		!options.config &&
		dependsOn(projectRoot, "@neon/vite")
			? formatScriptCommand(pm, projectRoot, "dev")
			: undefined;
	const dev = ownDev ?? `${cli} dev`;
	const ownDeploy =
		options.add?.vite && !options.config
			? formatScriptCommand(pm, projectRoot, "deploy")
			: undefined;
	const functions = plan.functions.map((fn) => ({
		slug: fn.slug,
		name: fn.name,
		...(fn.operation ? { operation: fn.operation } : {}),
		source: displayPath(join(targetDir, fn.file), cwd),
	}));
	const nextSteps: string[] = [];
	const next: string[] = [];
	const missingConfig =
		configPackages.length > 0 ? missingDependencies(projectRoot) : [];
	if (template.python && !installed) {
		nextSteps.push(
			`Lock its dependencies: \`${lockHint}\` (a deploy needs uv.lock).`,
		);
		next.push(lockHint);
	}
	if (missingConfig.length > 0) {
		nextSteps.push(
			`Install the Neon config packages: \`${installHint(missingConfig)}\``,
		);
		next.push(installHint(missingConfig));
	}
	if (dependencies.length > 0 && !installed) {
		nextSteps.push(
			`Install the template's dependencies: \`${installHint(dependencies, true)}\``,
		);
		next.push(installHint(dependencies, true));
	}
	const environment = toSet.map(({ name }) => name);
	const variables = toSet
		.map((variable) => `${variable.name} (${variable.description})`)
		.join(", ");
	const envFile = displayPath(resolveEnvFilePath(location), cwd);
	const names = environment.join(", ");
	if (variables && register && !template.python) {
		nextSteps.push(
			`Set ${variables} in ${envFile} (\`${dev}\` loads it automatically).`,
		);
		next.push(`Set ${names} in ${envFile} (${dev} loads it automatically)`);
	} else if (variables && register) {
		// The deploy below passes it with --env.
		nextSteps.push(`Set ${variables} in ${envFile}.`);
		next.push(`Set ${names} in ${envFile}`);
	} else if (variables && template.python) {
		// `functions add` declares no env, and a deploy sends only the env neon.ts declares.
		nextSteps.push(
			`After adding it, declare ${variables} in its env in neon.ts, and set them in ${envFile}.`,
		);
		next.push(
			`Declare ${names} in its env in neon.ts, and set them in ${envFile}`,
		);
	} else if (variables) {
		nextSteps.push(`Set ${variables} in your shell.`);
		next.push(`Set ${names} in your shell`);
	}
	if (plan.routes) {
		nextSteps.push(
			`Routes: ${plan.routes.join(", ")}. Other paths return 404.`,
		);
	}
	if (registration && registration.kept.length > 0) {
		nextSteps.push(
			`${displayPath(configPath, cwd)} already declares ${registration.kept.join(", ")}, so it keeps yours. Check them against the template's neon.ts.`,
		);
	}
	if (!registration && edits.length > 0) {
		const needed = edits.map(describeEdit).join(", ");
		nextSteps.push(
			`Declare what the template needs in neon.ts: ${needed}.`,
		);
		next.push(`Declare ${needed} in neon.ts`);
	}
	if (register && template.python) {
		// `neon dev` can't run a Python function yet: it leaves one out with a warning.
		const flag = options.config ? ` --config ${options.config}` : "";
		const envFlag = variables ? ` --env ${envFile}` : "";
		nextSteps.push(
			`Next: \`${cli} config apply${flag}${envFlag}\` to deploy.`,
		);
		next.push(`${cli} config apply${flag}${envFlag}`);
	} else if (register) {
		const flag = options.config ? ` --config ${options.config}` : "";
		const envFlag = variables ? ` --env ${envFile}` : "";
		const runDev = ownDev
			? commandFrom(projectRoot, ownDev)
			: `${cli} dev${flag}`;
		const deploy = ownDeploy
			? commandFrom(projectRoot, ownDeploy)
			: `${cli} config apply${flag}${envFlag}`;
		nextSteps.push(
			`Next: \`${runDev}\` to run it locally, \`${deploy}\` to deploy.`,
		);
		next.push(runDev, deploy);
	} else if (template.python) {
		// Declaring it in neon.ts records its entrypoint for every later deploy. `functions
		// add` resolves --source against neon.ts's directory, so the hint does too.
		for (const fn of plan.functions) {
			const rel = relative(projectRoot, join(targetDir, fn.file))
				.split(sep)
				.join("/");
			const source = rel === "" ? "." : rel;
			const config = options.config ? ` --config ${options.config}` : "";
			const add = `${cli} functions add ${fn.slug}${config} --source ${source} --entrypoint ${fn.python?.entrypoint ?? "main:app"} -y`;
			nextSteps.push(`Next: \`${add}\` to declare it in neon.ts.`);
			next.push(add);
		}
	} else {
		const envFlags = environment
			.map((name) => ` --env ${name}=<value>`)
			.join("");
		for (const fn of functions) {
			nextSteps.push(
				`Next: \`${cli} dev --source ${fn.source}\` to run ${fn.slug} locally, \`${cli} functions deploy ${fn.slug} --src ${fn.source}${envFlags}\` to deploy.`,
			);
			next.push(
				`${cli} dev --source ${fn.source}`,
				`${cli} functions deploy ${fn.slug} --src ${fn.source}${envFlags}`,
			);
		}
	}

	if (registry.official) recordScaffoldedTemplate(template.id);
	return {
		cancelled: false,
		template: template.id,
		title: template.title,
		provider,
		runtime: template.python ? "python314" : "nodejs24",
		layout: plan.layout,
		operations: operations.map(({ id }) => id),
		...(plan.routes ? { routes: plan.routes } : {}),
		functions,
		directory,
		...(registration && registration.changes.length > 0
			? {
					config: {
						path: displayPath(configPath, cwd),
						action: registration.created ? "created" : "updated",
						changes: registration.changes,
					},
				}
			: {}),
		dependencies: [...dependencies],
		packages,
		packageManager: pm,
		installed,
		install: template.python
			? !install
				? "skipped"
				: installed
					? "installed"
					: "failed"
			: packages.length === 0 || !install
				? "skipped"
				: missingConfig.length > 0 ||
						(dependencies.length > 0 && !installed)
					? "failed"
					: "installed",
		environment,
		...(envExample.added.length > 0
			? {
					envExample: {
						path: displayPath(envExample.path, cwd),
						added: envExample.added,
					},
				}
			: {}),
		nextSteps,
		next,
	};
};

type ScaffoldedTemplate = Extract<
	ScaffoldFromTemplateResult,
	{ cancelled: false }
>;

export const formatNewFunctionDone = (result: ScaffoldedTemplate): string => {
	const plural = result.functions.length !== 1;
	const rows: InitDoneRow[] = [
		{ label: "Template", value: `${result.title} (${result.provider})` },
		{
			label: plural ? "Functions" : "Function",
			value: result.functions.map(({ slug }) => slug).join(", "),
		},
		{ label: "Directory", value: result.directory },
	];
	if (result.routes) {
		rows.push({
			label: "Routes",
			value: `${result.routes.join(", ")} (other paths return 404)`,
		});
	}
	rows.push({
		label: "Config",
		value: result.config
			? `${result.config.path} ${result.config.action}: ${result.config.changes.join(", ")}`
			: "not added",
	});
	if (result.runtime === "python314") {
		rows.push({
			label: "Dependencies",
			value:
				result.install === "failed"
					? "uv lock failed"
					: result.install === "installed"
						? "locked with uv"
						: "not locked",
		});
	} else if (result.packages.length > 0) {
		rows.push({
			label: "Dependencies",
			value:
				result.install === "failed"
					? "install failed"
					: result.install === "installed"
						? `installed with ${result.packageManager}`
						: "not installed",
		});
	}
	if (result.envExample) {
		rows.push({
			label: "Env",
			value: `${result.envExample.added.join(", ")} added to ${result.envExample.path}`,
		});
	} else if (result.environment.length > 0) {
		rows.push({ label: "Env", value: result.environment.join(", ") });
	}
	return formatInitDone({
		heading:
			result.install === "failed"
				? "Setup did not finish."
				: plural
					? "Functions created."
					: "Function created.",
		rows,
		next: result.next,
	});
};

const pickTemplate = async (
	entries: readonly RegistryIndexEntry[],
): Promise<string | undefined> => {
	const answer = await prompts({
		type: "select",
		name: "value",
		message: "Which template would you like to use?",
		choices: entries.map((entry) => ({
			title: `${entry.title} (${providerOf(entry)})`,
			description: entry.description,
			value: entry.id,
		})),
		initial: 0,
	});
	return typeof answer.value === "string" ? answer.value : undefined;
};

export const handleNew = async (props: NewFunctionProps): Promise<void> => {
	const interactive = props.yes !== true && canPrompt(props);
	assertSlug(props.slug);
	const registry = await openRegistry();
	let template = props.template;
	if (template === undefined) {
		if (!interactive) {
			throw new Error(
				`No template selected. Re-run in an interactive terminal to pick one, or pass a template ID. Available templates: ${registry.entries
					.map((entry) => entry.id)
					.join(", ")}.`,
			);
		}
		template = await pickTemplate(registry.entries);
		if (template === undefined) {
			log.info("Cancelled; no files were changed.");
			return;
		}
	}
	if (!structured(props)) {
		log.info(
			'Fetching template "%s" from the Function Registry…',
			template,
		);
	}
	const result = await scaffoldFromTemplate({
		template,
		slug: props.slug,
		operations: props.operation,
		allOperations: props.allOperations,
		dir: props.dir,
		force: props.force,
		install: props.install ?? (props.yes === true ? true : undefined),
		addToConfig: props.addToConfig,
		config: props.config,
		contextFile: props.contextFile,
		registry,
		interactive,
	});
	printNewFunction(props, result);
};

export const printNewFunction = (
	props: OutputProps,
	result: ScaffoldFromTemplateResult,
): void => {
	if (result.cancelled) {
		log.info("Cancelled; no files were changed.");
		return;
	}

	if (structured(props)) {
		writer(props).end(
			{
				template: result.template,
				runtime: result.runtime,
				layout: result.layout,
				operations: result.operations,
				routes: result.routes ?? null,
				functions: result.functions,
				directory: result.directory,
				config: result.config
					? { path: result.config.path, action: result.config.action }
					: null,
				dependencies: result.dependencies,
				installed: result.installed,
				environment: result.environment,
				env_example: result.envExample ?? null,
				next_steps: result.nextSteps,
			},
			{ fields: NEW_FUNCTION_FIELDS },
		);
		return;
	}

	printInitDone(formatNewFunctionDone(result));
};
