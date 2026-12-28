import {
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, posix, relative, resolve } from "node:path";
import { recordScaffoldedTemplate } from "../analytics.js";
import {
	ConfigEditError,
	declaredBucket,
	editNeonConfig,
} from "../config_edit.js";
import { renderNeonConfig } from "../config_template.js";
import { canPrompt, experimentalEnabled } from "../env.js";
import { didYouMean } from "../errors.js";
import type { Feature } from "../functions/feature.js";
import type { RegistryIndexEntry } from "../functions/registry.js";
import {
	openRegistry,
	openViteRegistry,
	type Registry,
} from "../functions/source.js";
import { formatInitDone, printInitDone } from "../init/chrome.js";
import { log } from "../log.js";
import { projectConfigPath, projectDir } from "../project.js";
import { getCliName } from "../utils/cli_name.js";
import {
	dependsOn,
	formatInstallCommand,
	installArgs,
	LOCKFILE_NAMES,
	type PackageManager,
	repoRoot,
	resolvePackageManager,
	runCommandWithDetail,
	undeclaredPackages,
} from "../utils/package_manager.js";
import { writer } from "../writer.js";
import { commandFrom, shellQuote } from "./config.js";
import { displayPath } from "./env_output.js";
import {
	assertSlug,
	type OutputProps,
	printNewFunction,
	scaffoldFromTemplate,
	structured,
	templateEntries,
} from "./functions_new.js";

export type AddTemplateProps = OutputProps & {
	template: string;
	slug?: string;
	operation?: string[];
	allOperations?: boolean;
	config?: string;
	contextFile?: string;
	install: boolean;
	yes?: boolean;
};

/** `neon functions add [slug] --template <id>` */
export const addTemplate = async (props: AddTemplateProps): Promise<void> => {
	assertSlug(props.slug);
	const { template: id } = props;
	const location = {
		cwd: process.cwd(),
		...(props.contextFile ? { contextFile: props.contextFile } : {}),
	};
	const configPath = props.config
		? resolve(props.config)
		: (projectConfigPath(location) ??
			join(projectDir(location), "neon.ts"));
	const projectRoot = dirname(configPath);

	// Keeps the output of the package manager out of the JSON on stdout.
	const run: typeof runCommandWithDetail = (cmd, args, cwd, env, options) =>
		runCommandWithDetail(cmd, args, cwd, env, {
			...options,
			toStderr: structured(props),
		});

	const vite = experimentalEnabled() && dependsOn(projectRoot, "@neon/vite");
	const own = vite ? await openViteRegistry() : undefined;
	const entry = own?.entries.find((candidate) => candidate.id === id);
	const feature = entry && (await own?.readFeature(entry));
	if (own && entry && feature) {
		if (props.slug ?? props.operation ?? props.allOperations) {
			throw new Error(
				`${id} adds files to the app, not a function, so it takes no slug, --operation or --all-operations. Run \`${getCliName()} functions add --template ${id}\`.`,
			);
		}
		const files = await own.loadFeatureFiles(entry, feature);
		const result = await addFeature(feature, files, {
			configPath,
			projectRoot,
			install: props.install,
			run,
		});
		if (own.official) recordScaffoldedTemplate(id);
		printFeature(props, result);
		return;
	}

	const registry =
		own && entry
			? await checkedRegistry(own, entry, projectRoot)
			: await plainRegistry(id, vite, own);
	const result = await scaffoldFromTemplate({
		template: id,
		slug: props.slug,
		operations: props.operation,
		allOperations: props.allOperations,
		install: props.install,
		config: props.config,
		contextFile: props.contextFile,
		registry,
		interactive: props.yes !== true && canPrompt(props),
		run,
		add: { vite },
	});
	printNewFunction(props, result);
};

/** `own`, once the project has everything that the template imports. */
const checkedRegistry = async (
	own: Registry,
	entry: RegistryIndexEntry,
	projectRoot: string,
): Promise<Registry> => {
	const loaded = await own.load(entry);
	const missing = missingImports(projectRoot, loaded.sources);
	if (missing.length > 0) {
		throw new Error(
			`${entry.id} imports ${missing.join(" and ")}, which this project doesn't have. Nothing was changed. \`${getCliName()} functions new ${entry.id}\` installs the plain template.`,
		);
	}
	return { ...own, load: async () => loaded };
};

const plainRegistry = async (
	id: string,
	vite: boolean,
	own: Registry | undefined,
): Promise<Registry> => {
	const registry = await openRegistry();
	if (registry.entries.some((entry) => entry.id === id)) {
		if (vite) {
			log.info(
				"%s has no version for @neon/vite, so this is the plain template. It doesn't use the sign-in of the app.",
				id,
			);
		}
		return registry;
	}
	if (!vite && experimentalEnabled()) {
		const other = await openViteRegistry();
		const entry = other?.entries.find((candidate) => candidate.id === id);
		const feature = entry && (await other?.readFeature(entry));
		if (feature) {
			throw new Error(
				`${id} needs a project with @neon/vite. In this one, use \`${getCliName()} functions add --template ${feature.plain}\`.`,
			);
		}
	}
	throw unknownTemplate(id, templateEntries(registry, own));
};

const MAX_CLOSE_MATCHES = 5;

/** The ids that share a word with `id`, such as `presigned-uploads` for `file-upload`. */
const closeMatches = (id: string, ids: readonly string[]): string[] => {
	const words = id.toLowerCase().split(/[^a-z0-9]+/);
	const same = (a: string, b: string) =>
		a === b ||
		(Math.min(a.length, b.length) > 3 &&
			(a.startsWith(b) || b.startsWith(a)));
	return ids
		.map((candidate) => ({
			candidate,
			shared: candidate
				.split("-")
				.filter((word) => words.some((other) => same(word, other)))
				.length,
		}))
		.filter(({ shared }) => shared > 0)
		.sort((a, b) => b.shared - a.shared)
		.slice(0, MAX_CLOSE_MATCHES)
		.map(({ candidate }) => candidate);
};

const unknownTemplate = (
	id: string,
	entries: readonly { id: string }[],
): Error => {
	const ids = entries.map((entry) => entry.id);
	const matches = closeMatches(id, ids);
	const hint =
		matches.length > 0
			? ` Close matches: ${matches.join(", ")}.`
			: didYouMean([id], ids);
	return new Error(
		`Unknown function template.${hint} \`${getCliName()} functions templates list\` shows all of them.`,
	);
};

/** The files of the project that `files` import, and that neither of them has. */
const missingImports = (
	projectRoot: string,
	files: ReadonlyMap<string, string>,
): string[] => {
	const own = new Set(
		[...files.keys()].map((path) => path.replace(/\.tsx?$/, "")),
	);
	const imported = [...files].flatMap(([file, source]) =>
		[...source.matchAll(/ from "(@|\.{1,2})\/([^"]+)"/g)].map(
			([, base = "", path = ""]) =>
				base === "@"
					? path
					: posix.join(posix.dirname(file), base, path),
		),
	);
	return [...new Set(imported)].filter(
		(path) =>
			!own.has(path) &&
			![".ts", ".tsx", "/index.ts", "/index.tsx"].some((end) =>
				existsSync(join(projectRoot, path + end)),
			),
	);
};

type AddedFeature = {
	feature: Feature;
	configPath: string;
	action: "created" | "updated";
	/** Empty when neon.ts has the buckets already, or can't be edited. */
	changes: string[];
	packageManager: PackageManager;
	/** The packages that the project did not have. */
	dependencies: string[];
	installed: boolean;
	steps: string[];
};

const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/** Everything that can be refused is checked before the first change. */
const addFeature = async (
	feature: Feature,
	files: ReadonlyMap<string, string>,
	{
		configPath,
		projectRoot,
		install,
		run,
	}: {
		configPath: string;
		projectRoot: string;
		install: boolean;
		run: typeof runCommandWithDetail;
	},
): Promise<AddedFeature> => {
	const { id } = feature;
	const dependencies = undeclaredPackages(projectRoot, feature.dependencies);
	const existing = feature.files.filter((file) =>
		existsSync(join(projectRoot, file)),
	);
	if (existing.length > 0) {
		throw new Error(
			`This project already has ${existing.join(", ")}. Nothing was changed.`,
		);
	}
	const missing = missingImports(projectRoot, files);
	if (missing.length > 0) {
		throw new Error(
			`${id} imports ${missing.join(" and ")}, which this project doesn't have. Nothing was changed.`,
		);
	}
	const created = !existsSync(configPath);
	const config = planBuckets(feature, configPath);

	const pm = resolvePackageManager(projectRoot);
	const folder = relative(process.cwd(), projectRoot);
	const undo = restorePoint(projectRoot, configPath);
	const stop = new AbortController();
	const interrupt = () => stop.abort();
	for (const name of STOP_SIGNALS) process.on(name, interrupt);
	let cleanUp = "";
	try {
		for (const [path, contents] of files) undo.create(path, contents);
		if (config.source !== undefined) {
			writeFileSync(configPath, config.source);
		}
		if (install && dependencies.length > 0) {
			// npm takes back what it unpacked when it fails, but not when it is stopped.
			cleanUp = ` \`${commandFrom(projectRoot, formatInstallCommand(pm))}\` cleans up node_modules.`;
			const result = await run(
				pm,
				installArgs(pm, dependencies, {
					exact: true,
					dir: projectRoot,
				}),
				projectRoot,
				undefined,
				{ signal: stop.signal },
			);
			if (!result.ok && !stop.signal.aborted) {
				throw new Error(
					`Could not install the packages of ${id} with ${pm} (${result.detail}).`,
				);
			}
		}
		if (stop.signal.aborted) throw new Error("Interrupted.");
	} catch (error) {
		undo.restore();
		const why = error instanceof Error ? error.message : String(error);
		throw new Error(
			`${why} The files of the project are as they were.${cleanUp}`,
		);
	} finally {
		for (const name of STOP_SIGNALS) process.off(name, interrupt);
	}

	return {
		feature,
		configPath,
		action: created ? "created" : "updated",
		changes: config.changes,
		packageManager: pm,
		dependencies,
		installed: install,
		steps: [
			// The paths and the commands below are for the folder of neon.ts.
			...(folder === "" ? [] : [`cd ${shellQuote(folder)}`]),
			...(install || dependencies.length === 0
				? []
				: [
						formatInstallCommand(pm, dependencies, {
							exact: true,
							dir: projectRoot,
						}),
					]),
			...config.steps,
			...feature.steps,
			...feature.scripts.map(([script = "", ...args]) =>
				[
					pm,
					"run",
					script,
					...(pm === "npm" && args.length > 0 ? ["--"] : []),
					...args,
				].join(" "),
			),
		],
	};
};

const planBuckets = (
	{ id, buckets }: Feature,
	configPath: string,
): { source?: string; changes: string[]; steps: string[] } => {
	const file = displayPath(configPath, process.cwd());
	let source = existsSync(configPath)
		? readFileSync(configPath, "utf8")
		: renderNeonConfig([]);
	const changes: string[] = [];
	try {
		for (const name of buckets) {
			const declared = declaredBucket(source, name);
			if (declared === "private") continue;
			if (declared === "other") {
				throw new Error(
					`buckets.${name} in ${file} is not declared as private, and ${id} stores private files in it. Rename that bucket, then run this again. Nothing was changed.`,
				);
			}
			const edit = editNeonConfig(source, { kind: "bucket", name });
			source = edit.source;
			changes.push(...edit.changes);
		}
	} catch (error) {
		if (!(error instanceof ConfigEditError)) throw error;
		// Such as a config that a function returns. The user can still declare it.
		const entries = buckets
			.map((name) => `${name}: { access: "private" }`)
			.join(", ");
		return {
			changes: [],
			steps: [
				`${file}: add ${entries} to buckets. The files are only safe in a private bucket.`,
			],
		};
	}
	return changes.length > 0
		? { source, changes, steps: [] }
		: { changes, steps: [] };
};

/** Remembers what an install changes: neon.ts, the manifests, and the files it creates. */
const restorePoint = (projectRoot: string, configPath: string) => {
	const root = realpathSync(projectRoot);
	const top = repoRoot(root) ?? root;
	const directories = [root];
	for (let dir = root; dir !== top; dir = dirname(dir)) {
		directories.push(dirname(dir));
	}
	const before = [
		configPath,
		join(root, "package.json"),
		...directories.flatMap((dir) =>
			[...LOCKFILE_NAMES, "pnpm-workspace.yaml"].map((name) =>
				join(dir, name),
			),
		),
	].map((path) => ({
		path,
		contents: existsSync(path) ? readFileSync(path) : undefined,
	}));
	const created: string[] = [];
	const folders: string[] = [];
	return {
		create: (path: string, contents: string) => {
			const target = join(projectRoot, path);
			for (
				let folder = dirname(target);
				!existsSync(folder);
				folder = dirname(folder)
			) {
				folders.push(folder);
			}
			mkdirSync(dirname(target), { recursive: true });
			const file = openSync(target, "wx");
			created.push(target); // Also one that is only written in part.
			try {
				writeFileSync(file, contents);
			} finally {
				closeSync(file);
			}
		},
		restore: () => {
			for (const path of created) rmSync(path, { force: true });
			// The deepest first. One that someone else has used since then stays.
			for (const folder of folders.sort((a, b) => b.length - a.length)) {
				if (existsSync(folder) && readdirSync(folder).length === 0) {
					rmdirSync(folder);
				}
			}
			for (const { path, contents } of before) {
				if (contents === undefined) rmSync(path, { force: true });
				else if (
					!existsSync(path) ||
					!contents.equals(readFileSync(path))
				) {
					writeFileSync(path, contents);
				}
			}
		},
	};
};

const FEATURE_FIELDS = [
	"template",
	"files",
	"config",
	"dependencies",
	"installed",
	"next_steps",
] as const;

const printFeature = (props: OutputProps, result: AddedFeature): void => {
	const { feature, changes, steps } = result;
	const config = displayPath(result.configPath, process.cwd());
	if (structured(props)) {
		writer(props).end(
			{
				template: feature.id,
				files: feature.files,
				config:
					changes.length > 0
						? { path: config, action: result.action }
						: null,
				dependencies: result.dependencies,
				installed: result.installed,
				next_steps: steps,
			},
			{ fields: FEATURE_FIELDS },
		);
		return;
	}
	const [first = "", ...rest] = feature.files;
	printInitDone(
		formatInitDone({
			heading: `${feature.title} added.`,
			body: feature.description,
			rows: [
				{ label: "Files", value: first },
				...rest.map((value) => ({ label: "", value })),
				{
					label: "Config",
					value:
						changes.length > 0
							? `${config} ${result.action}: ${changes.join(", ")}`
							: "not changed",
				},
				...(result.dependencies.length > 0
					? [
							{
								label: "Dependencies",
								value: result.installed
									? `installed with ${result.packageManager}`
									: "not installed",
							},
						]
					: []),
			],
			next: steps.map((step, index) => `${index + 1}. ${step}`),
		}),
	);
};
