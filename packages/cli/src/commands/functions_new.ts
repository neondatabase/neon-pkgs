import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { ensureCliUv } from "@neon/config-runtime";
import prompts from "prompts";
import { recordScaffoldedTemplate } from "../analytics.js";
import { classify, isCodeAt } from "../config_source.js";
import { canPrompt, experimentalEnabled } from "../env.js";
import { resolveEnvFilePath } from "../env_file.js";
import { didYouMean, REDACTED_INVALID_VALUE } from "../errors.js";
import { PromptCancelled, terminalPrompter } from "../functions/add_python.js";
import type { KeptPackage } from "../functions/kept_packages.js";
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
import { getCliName } from "../utils/cli_name.js";
import {
	derivedSlugIsTruncated,
	deriveFunctionSlug,
	FUNCTION_SLUG_HELP,
	FUNCTION_SLUG_PATTERN,
} from "../utils/function_slug.js";
import {
	dependsOn,
	formatInstallCommand,
	formatScriptCommand,
	installArgs,
	manifestDir,
	type PackageManager,
	resolvePackageManager,
	runCommandWithDetail,
	undeclaredPackages,
} from "../utils/package_manager.js";
import { writer } from "../writer.js";
import {
	type AddedToConfig,
	assertFunctionSlug,
	commandFrom,
	ensureConfigPackages,
	installCommandFrom,
	missingDependencies,
	shellQuote,
} from "./config.js";
import { functionAddHandler } from "./config_add_options.js";
import { displayPath } from "./env_output.js";
import {
	addFeature,
	missingImports,
	type OutputProps,
	printFeature,
	structured,
} from "./functions_feature.js";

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
	"kept_dependencies",
	"installed",
	"environment",
	"env_example",
	"next_steps",
] as const;

export type ScaffoldFromTemplateOptions = {
	template: string;
	slug?: string;
	/** Display name, for a template that makes one function. */
	name?: string;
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
			/** Packages of the template that the project already has. */
			kept: KeptPackage[];
			packages: string[];
			packageManager: PackageManager;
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
		| "slug"
		| "operations"
		| "cwd"
		| "registry"
		| "interactive"
		| "run"
	> &
	Omit<
		Parameters<typeof functionAddHandler>[0],
		"slug" | "install" | "run"
	> & {
		function?: string;
		template?: string;
		operation?: string[];
	};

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

/** The templates for a project: those for `@neon/vite` replace the plain ones with the same ID. */
const openTemplates = async (location: {
	config?: string;
	contextFile?: string;
}) => {
	const context = {
		cwd: process.cwd(),
		...(location.contextFile ? { contextFile: location.contextFile } : {}),
	};
	const configPath = location.config
		? resolve(location.config)
		: (projectConfigPath(context) ?? join(projectDir(context), "neon.ts"));
	const projectRoot = dirname(configPath);
	const vite = experimentalEnabled() && dependsOn(projectRoot, "@neon/vite");
	const [registry, own] = await Promise.all([
		openRegistry(),
		vite ? openViteRegistry() : undefined,
	]);
	const ids = new Set(own?.entries.map((entry) => entry.id));
	return {
		configPath,
		projectRoot,
		vite,
		registry,
		own,
		entries: [
			...(own?.entries ?? []),
			...registry.entries.filter((entry) => !ids.has(entry.id)),
		],
	};
};

export const listTemplates = async (
	props: OutputProps & { contextFile?: string },
): Promise<void> => {
	writeTemplates(props, (await openTemplates(props)).entries);
};

const unknownTemplate = (
	id: string,
	{ sources, entries }: Pick<Registry, "sources" | "entries">,
): Error => {
	const ids = entries.map((entry) => entry.id);
	return new Error(
		`Unknown function template ${REDACTED_INVALID_VALUE} in ${describeRegistrySources(sources)}.${didYouMean([id], ids)} Available templates: ${ids.join(", ")}.`,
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
	if (options.slug !== undefined) assertFunctionSlug(options.slug);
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
	if (options.slug === undefined && derivedSlugIsTruncated(template.id)) {
		log.warning(
			'Function slugs are limited to 20 characters, so template "%s" is scaffolded as "%s". Pass --slug to choose another slug.',
			template.id,
			slug,
		);
	}
	const plan = planScaffold(loaded, operations, slug);
	if (options.name !== undefined) {
		const [only, ...others] = plan.functions;
		if (!only || others.length > 0) {
			throw new Error(
				"--name is for one function, and this template makes several.",
			);
		}
		plan.functions = [{ ...only, name: options.name }];
	}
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
			throw new Error(`${problem} Or pass --no-add-to-config.`);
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
		throw new Error(
			plan.layout === "separate"
				? `${declared} The template sets these slugs, so another name doesn't change them. Remove them from neon.ts, pass --force to keep the declarations and overwrite the files, or pass --no-add-to-config.`
				: `${declared} Pass another name, --force to keep the declaration and overwrite the files, or --no-add-to-config.`,
		);
	}

	const vite = experimentalEnabled() && dependsOn(projectRoot, "@neon/vite");
	// The app sets what its neon.ts reads already, such as its own address.
	const known =
		vite && existsSync(configPath)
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

	writeScaffold(targetDir, plan.files);
	if (registration?.source !== undefined) {
		writeFileSync(configPath, registration.source);
	}
	if (envExample.contents !== undefined) {
		writeFileSync(envExample.path, envExample.contents);
	}
	const pm = resolvePackageManager(projectRoot);
	const installHint = (packages: readonly string[], exact = false) =>
		installCommandFrom(projectRoot, pm, packages, { exact });
	// The CLI loads neon.ts with its own @neon/config, so a Python function needs no npm
	// packages; its install step is locking the project with uv.
	const configPackages =
		registration?.created && !template.python
			? missingDependencies(projectRoot)
			: [];
	const { keptPackages } = await import("../functions/kept_packages.js");
	// The app already runs on its own versions, and an exact pin would replace them.
	const planPackages = (installs: boolean) => {
		// Installing the config packages creates a missing package.json next to neon.ts.
		const dir =
			installs && configPackages.length > 0
				? projectRoot
				: manifestDir(projectRoot);
		const dependencies = undeclaredPackages(dir, template.dependencies);
		return {
			dir,
			dependencies,
			kept: keptPackages(dir, template.dependencies),
			packages: [...configPackages, ...dependencies],
		};
	};
	let planned = planPackages(options.install ?? interactive);
	let install = options.install === true;
	if (options.install === undefined && interactive) {
		if (template.python) {
			install =
				(await confirm(
					`Lock its dependencies with uv (\`uv lock\` in ${directory})?`,
					true,
				)) === true;
		} else if (planned.packages.length > 0) {
			install =
				(await confirm(
					`Install ${planned.packages.join(", ")} with ${pm}?`,
					true,
				)) === true;
		}
	}
	if (!install) planned = planPackages(false);
	const { dependencies, kept, packages } = planned;
	let hasConfigPackages = true;
	if (configPackages.length > 0) {
		hasConfigPackages = await ensureConfigPackages(projectRoot, {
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
	const script = (name: string) =>
		vite && !options.config
			? formatScriptCommand(pm, projectRoot, name)
			: undefined;
	const ownDev = script("dev");
	const ownDeploy = script("deploy");
	const dev = ownDev ?? `${cli} dev`;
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
	if (dependencies.length === 0 && kept.some((one) => !one.isInstalled)) {
		const command = commandFrom(planned.dir, formatInstallCommand(pm));
		nextSteps.push(`Install the project's packages: \`${command}\``);
		next.push(command);
	}
	const older = kept.filter(({ isOlder }) => isOlder);
	if (older.length > 0) {
		const upgrade = installHint(
			older.map(({ name, pinned }) => `${name}@${pinned}`),
			true,
		);
		const names = older.map(({ name }) => name).join(", ");
		const advice = `The template was made for a newer ${names}. If it fails:`;
		nextSteps.push(`${advice} \`${upgrade}\``);
		next.push(`${advice} ${upgrade}`);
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
		dependencies,
		kept,
		packages,
		packageManager: pm,
		install: template.python
			? !install
				? "skipped"
				: installed
					? "installed"
					: "failed"
			: packages.length === 0 || !install
				? "skipped"
				: !hasConfigPackages || (dependencies.length > 0 && !installed)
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
	if (result.kept.length > 0) {
		rows.push({
			label: "Kept",
			value: result.kept
				.map(({ name, version, pinned }) => {
					const kept = version ? `${name} ${version}` : name;
					return version === pinned
						? kept
						: `${kept} (the template has ${pinned})`;
				})
				.join(", "),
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

/** These describe your own code, so there is no template to ask for. */
export const OWN_CODE = [
	"source",
	"runtime",
	"entrypoint",
	"framework",
	"build",
] as const;

export const TEMPLATE_FLAGS = [
	"operation",
	"allOperations",
	"dir",
	"force",
	"addToConfig",
] as const;

/** `neon functions add` and `neon functions new`, which are the same command. */
export const handleNew = async (props: NewFunctionProps): Promise<void> => {
	try {
		await addFunction(props);
	} catch (error) {
		if (!(error instanceof PromptCancelled)) throw error;
		log.info("%s", error.message);
	}
};

const addFunction = async (props: NewFunctionProps): Promise<void> => {
	const interactive = props.yes !== true && canPrompt(props);
	const isOwnCode = OWN_CODE.some((flag) => props[flag] !== undefined);
	const isTemplate = TEMPLATE_FLAGS.some((flag) => props[flag] !== undefined);
	let { function: slug, template: id } = props;
	if (slug !== undefined && !FUNCTION_SLUG_PATTERN.test(slug)) {
		if (id === undefined && /^[a-z0-9]+(-[a-z0-9]+)+$/.test(slug)) {
			log.info(
				"If this is a template, run: %s functions add %s --template %s (without --template you get an empty handler)",
				getCliName(),
				deriveFunctionSlug(slug),
				slug,
			);
		}
		assertFunctionSlug(slug);
	}
	if (props.config !== undefined && !existsSync(resolve(props.config))) {
		throw new Error("The file passed as --config does not exist.");
	}
	if (id === undefined && isTemplate) {
		throw new Error(
			`--operation, --all-operations, --dir, --force and --no-add-to-config need a template: ${getCliName()} functions add <name> --template <id>`,
		);
	}
	if (id === undefined && slug === undefined && !interactive) {
		throw new Error(
			`Pass the function's name as the argument, such as \`${getCliName()} functions add hello\`, or --template <id>. \`${getCliName()} functions add --help\` lists the IDs.`,
		);
	}
	// Keeps the output of the package manager out of the JSON on stdout.
	const run: typeof runCommandWithDetail = (cmd, args, cwd, env, options) =>
		runCommandWithDetail(cmd, args, cwd, env, {
			...options,
			toStderr: structured(props),
		});
	const install = async (
		packages: readonly string[],
		pm: PackageManager,
	): Promise<boolean> =>
		props.install ??
		(!interactive ||
			(packages.length > 0 &&
				(await confirm(
					`Install ${packages.join(", ")} with ${pm}?`,
					true,
				)) === true));
	const askName = (suggestion: string) =>
		terminalPrompter.text(
			"Name of the function",
			suggestion,
			(value) => FUNCTION_SLUG_PATTERN.test(value) || FUNCTION_SLUG_HELP,
		);

	const fromTemplate =
		id !== undefined ||
		(interactive &&
			!isOwnCode &&
			(await terminalPrompter.select(
				`What should ${slug ?? "the function"} start from?`,
				[
					{ title: "Empty handler", value: "empty" },
					{ title: "From a template", value: "template" },
				],
				"empty",
			)) === "template");
	if (!fromTemplate) {
		slug ??= await askName("hello");
		const added = await functionAddHandler({
			...props,
			slug,
			yes: !interactive,
			install,
			run,
		});
		if (!added) return;
		if (!interactive && !isOwnCode) {
			log.info(
				"%s has no template. If you wanted one, remove %s from %s, then run: %s functions add %s --template <id>%s",
				slug,
				slug,
				displayPath(added.configPath, process.cwd()),
				getCliName(),
				slug,
				props.config ? ` --config ${shellQuote(props.config)}` : "",
			);
		}
		printOwnFunction(props, added);
		return;
	}

	const { configPath, projectRoot, vite, registry, own, entries } =
		await openTemplates(props);
	id ??= await terminalPrompter.select(
		"Which template would you like to use?",
		entries.map((entry) => ({
			title: `${entry.title} (${providerOf(entry)})`,
			description: entry.description,
			value: entry.id,
		})),
		entries[0]?.id ?? "",
	);
	const entry = entries.find((candidate) => candidate.id === id);
	if (!entry) throw unknownTemplate(id, { ...registry, entries });
	const isOwn = own?.entries.includes(entry);
	const feature = isOwn ? await own?.readFeature(entry) : undefined;
	if (own && feature) {
		if (isTemplate || props.name !== undefined) {
			throw new Error(
				`${id} adds files to the app, not a function, so it takes no flags of a function.`,
			);
		}
		if (slug !== undefined) {
			log.info(
				"%s adds files to the app, not a function, so the name %s isn't used.",
				id,
				slug,
			);
		}
		const files = await own.loadFeatureFiles(entry, feature);
		const result = await addFeature(feature, files, {
			configPath,
			projectRoot,
			install,
			run,
		});
		if (own.official) recordScaffoldedTemplate(id);
		printFeature(props, result);
		return;
	}
	if (interactive) slug ??= await askName(deriveFunctionSlug(id));
	if (!structured(props)) {
		log.info('Fetching template "%s" from the Function Registry…', id);
	}
	if (vite && !isOwn) {
		log.info(
			"%s has no version for @neon/vite, so this is the plain template. It doesn't use the sign-in of the app.",
			id,
		);
	}
	const result = await scaffoldFromTemplate({
		...props,
		template: id,
		slug,
		operations: props.operation,
		install: props.install ?? (interactive ? undefined : true),
		registry:
			own && isOwn
				? await withImports(own, entry, projectRoot)
				: registry,
		interactive,
		run,
	});
	printNewFunction(props, result);
};

/** `own`, once the project has everything that the template imports. */
const withImports = async (
	own: Registry,
	entry: RegistryIndexEntry,
	projectRoot: string,
): Promise<Registry> => {
	const loaded = await own.load(entry);
	const missing = missingImports(projectRoot, loaded.sources);
	if (missing.length > 0) {
		throw new Error(
			`${entry.id} imports ${missing.join(" and ")}, which this project doesn't have. Nothing was changed.`,
		);
	}
	return { ...own, load: async () => loaded };
};

const printNewFunction = (
	props: OutputProps,
	result: ScaffoldFromTemplateResult,
): void => {
	if (result.cancelled) {
		log.info("Cancelled; no files were changed.");
		return;
	}
	if (result.install === "failed") process.exitCode = 1;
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
				kept_dependencies: result.kept.map(({ name, version }) =>
					version ? `${name}@${version}` : name,
				),
				installed: result.install === "installed",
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

/** A person has read the steps already, so this is only for JSON and YAML. */
const printOwnFunction = (
	props: OutputProps,
	{ edit, configPath, created, install, nextSteps }: AddedToConfig,
): void => {
	if (install === "failed") process.exitCode = 1;
	if (!structured(props) || edit.kind !== "function") return;
	const source = displayPath(
		resolve(dirname(configPath), edit.source),
		process.cwd(),
	);
	writer(props).end(
		{
			template: null,
			runtime: edit.python ? "python314" : "nodejs24",
			layout: null,
			operations: [],
			routes: null,
			functions: [{ slug: edit.slug, name: edit.name, source }],
			directory: dirname(source),
			config: {
				path: displayPath(configPath, process.cwd()),
				action: created ? "created" : "updated",
			},
			dependencies: [],
			kept_dependencies: [],
			installed: install === "installed",
			environment: [],
			env_example: null,
			next_steps: nextSteps,
		},
		{ fields: NEW_FUNCTION_FIELDS },
	);
};
