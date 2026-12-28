import {
	existsSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { recordScaffoldedTemplate } from "../analytics.js";
import {
	ConfigEditError,
	declaredBucket,
	editNeonConfig,
} from "../config_edit.js";
import { renderNeonConfig } from "../config_template.js";
import { canPrompt, experimentalEnabled } from "../env.js";
import { didYouMean } from "../errors.js";
import type { LoadedFeature } from "../functions/feature.js";
import { openRegistry, openViteRegistry } from "../functions/source.js";
import { formatInitDone, printInitDone } from "../init/chrome.js";
import { log } from "../log.js";
import { projectConfigPath, projectDir } from "../project.js";
import { getCliName } from "../utils/cli_name.js";
import {
	dependsOn,
	installArgs,
	LOCKFILE_NAMES,
	type PackageManager,
	repoRoot,
	resolvePackageManager,
	runCommandWithDetail,
	undeclaredPackages,
} from "../utils/package_manager.js";
import { writer } from "../writer.js";
import { commandFrom, installCommandFrom } from "./config.js";
import { displayPath } from "./env_output.js";
import {
	assertSlug,
	type OutputProps,
	printNewFunction,
	scaffoldFromTemplate,
	structured,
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

	const viteRegistry = experimentalEnabled()
		? await openViteRegistry()
		: undefined;
	const vite = experimentalEnabled() && dependsOn(projectRoot, "@neon/vite");
	const viteEntry = viteRegistry?.entries.find((entry) => entry.id === id);
	const loaded = viteEntry && (await viteRegistry?.loadFeature(viteEntry));
	if (loaded) {
		if (!vite) {
			throw new Error(
				`${id} needs a project with @neon/vite. In this one, use \`${getCliName()} functions add --template ${loaded.feature.plain}\`.`,
			);
		}
		if (props.slug !== undefined) {
			throw new Error(
				`${id} is more than one function, so it takes no slug. Run \`${getCliName()} functions add --template ${id}\`.`,
			);
		}
		const result = await addFeature(loaded, {
			configPath,
			projectRoot,
			install: props.install,
		});
		if (viteRegistry?.official) recordScaffoldedTemplate(id);
		printFeature(props, result);
		return;
	}

	const own = vite && viteEntry ? viteRegistry : undefined;
	const registry = own ?? (await openRegistry());
	if (!registry.entries.some((entry) => entry.id === id)) {
		throw unknownTemplate(id, [
			...registry.entries,
			...((vite && viteRegistry?.entries) || []),
		]);
	}
	if (own && viteEntry) {
		const { sources } = await own.load(viteEntry);
		const missing = missingImports(projectRoot, sources);
		if (missing.length > 0) {
			throw new Error(
				`${id} imports ${missing.join(" and ")}, which this project doesn't have. Nothing was changed. \`${getCliName()} functions new ${id}\` installs the plain template.`,
			);
		}
	} else if (vite) {
		log.info(
			"%s has no version for @neon/vite, so this is the plain template. It doesn't use the sign-in of the app.",
			id,
		);
	}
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
		add: { vite },
	});
	printNewFunction(props, result);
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
	const ids = [...new Set(entries.map((entry) => entry.id))];
	const matches = closeMatches(id, ids);
	const hint =
		matches.length > 0
			? ` Close matches: ${matches.join(", ")}.`
			: didYouMean([id], ids);
	return new Error(
		`Unknown function template.${hint} \`${getCliName()} functions templates list\` shows all of them.`,
	);
};

/** What `files` import with `@/` that neither they nor the project have. */
const missingImports = (
	projectRoot: string,
	files: ReadonlyMap<string, string>,
): string[] => {
	const own = new Set(
		[...files.keys()].map((path) => path.replace(/\.tsx?$/, "")),
	);
	const imports = [...files.values()].flatMap((source) =>
		[...source.matchAll(/ from "@\/([^"]+)"/g)].map(
			([, path = ""]) => path,
		),
	);
	return [...new Set(imports)]
		.filter(
			(path) =>
				!own.has(path) &&
				![".ts", ".tsx", "/index.ts", "/index.tsx"].some((end) =>
					existsSync(join(projectRoot, path + end)),
				),
		)
		.map((path) => `@/${path}`);
};

type AddedFeature = {
	feature: LoadedFeature["feature"];
	configPath: string;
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
	{ feature, files }: LoadedFeature,
	{
		configPath,
		projectRoot,
		install,
	}: { configPath: string; projectRoot: string; install: boolean },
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
	const config = planBuckets(feature, configPath);

	const pm = resolvePackageManager(projectRoot);
	const undo = restorePoint(projectRoot, configPath);
	const stop = new AbortController();
	const interrupt = () => stop.abort();
	for (const name of STOP_SIGNALS) process.on(name, interrupt);
	try {
		for (const [path, contents] of files) undo.create(path, contents);
		if (config.source !== undefined) {
			writeFileSync(configPath, config.source);
		}
		if (install && dependencies.length > 0) {
			const result = await runCommandWithDetail(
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
		throw new Error(`${why} The files of the project are as they were.`);
	} finally {
		for (const name of STOP_SIGNALS) process.off(name, interrupt);
	}

	return {
		feature,
		configPath,
		changes: config.changes,
		packageManager: pm,
		dependencies,
		installed: install,
		steps: [
			...(install || dependencies.length === 0
				? []
				: [
						installCommandFrom(projectRoot, pm, dependencies, {
							exact: true,
						}),
					]),
			...config.steps,
			...feature.steps,
			...feature.scripts.map(([script = "", ...args]) =>
				commandFrom(
					projectRoot,
					[
						pm,
						"run",
						script,
						...(pm === "npm" && args.length > 0 ? ["--"] : []),
						...args,
					].join(" "),
				),
			),
		],
	};
};

const planBuckets = (
	{ id, buckets }: LoadedFeature["feature"],
	configPath: string,
): { source?: string; changes: string[]; steps: string[] } => {
	const file = displayPath(configPath, process.cwd());
	let source = existsSync(configPath)
		? readFileSync(configPath, "utf8")
		: renderNeonConfig([]);
	const changes: string[] = [];
	try {
		for (const name of buckets) {
			if (declaredBucket(source, name) === "other") {
				throw new Error(
					`${file} already declares buckets.${name}, and ${id} needs a private bucket with that name. Nothing was changed.`,
				);
			}
			const edit = editNeonConfig(source, { kind: "bucket", name });
			source = edit.source;
			changes.push(...edit.changes);
		}
	} catch (error) {
		if (!(error instanceof ConfigEditError)) throw error;
		// Such as a config that a function returns. The user can still declare it.
		const entries = buckets.map((name) => `${name}: {}`).join(", ");
		return { changes: [], steps: [`${file}: buckets: { ${entries} }`] };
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
	return {
		create: (path: string, contents: string) => {
			const target = join(projectRoot, path);
			const folder = mkdirSync(dirname(target), { recursive: true });
			if (folder !== undefined) created.push(folder);
			writeFileSync(target, contents, { flag: "wx" });
			created.push(target);
		},
		restore: () => {
			for (const path of created) {
				rmSync(path, { recursive: true, force: true });
			}
			for (const { path, contents } of before) {
				if (contents === undefined) rmSync(path, { force: true });
				else if (!contents.equals(readFileSync(path))) {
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
				config: changes.length > 0 ? { path: config, changes } : null,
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
							? `${config} updated: ${changes.join(", ")}`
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
