import {
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, posix, relative } from "node:path";
import {
	ConfigEditError,
	declaredBucket,
	editNeonConfig,
} from "../config_edit.js";
import { renderNeonConfig } from "../config_template.js";
import type { Feature } from "../functions/feature.js";
import { formatInitDone, printInitDone } from "../init/chrome.js";
import type { CommonProps } from "../types.js";
import {
	formatInstallCommand,
	installArgs,
	type PackageManager,
	resolvePackageManager,
	type runCommandWithDetail,
	undeclaredPackages,
} from "../utils/package_manager.js";
import { shellQuote } from "../utils/shell_quote.js";
import { writer } from "../writer.js";
import { displayPath } from "./env_output.js";

export type OutputProps = Pick<CommonProps, "output">;

export const structured = (props: OutputProps) =>
	props.output === "json" || props.output === "yaml";

/** The files of the project that `files` import, and that neither of them has. */
export const missingImports = (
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

/** Everything that can be refused is checked before the first change. */
export const addFeature = async (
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
		install: (
			packages: readonly string[],
			pm: PackageManager,
		) => Promise<boolean>;
		run: typeof runCommandWithDetail;
	},
): Promise<AddedFeature> => {
	const { id } = feature;
	const dependencies = undeclaredPackages(projectRoot, feature.dependencies);
	const existing = feature.files.filter((file) =>
		lstatSync(join(projectRoot, file), { throwIfNoEntry: false }),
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
	const installs = await install(dependencies, pm);
	const folder = relative(process.cwd(), projectRoot);
	if (installs && dependencies.length > 0) {
		const result = await run(
			pm,
			installArgs(pm, dependencies, { exact: true, dir: projectRoot }),
			projectRoot,
		);
		if (!result.ok) {
			throw new Error(
				`Could not install the packages of ${id} with ${pm} (${result.detail}). No files were added.`,
			);
		}
	}
	for (const [path, contents] of files) {
		const target = join(projectRoot, path);
		mkdirSync(dirname(target), { recursive: true });
		writeFileSync(target, contents, { flag: "wx" });
	}
	if (config.source !== undefined) writeFileSync(configPath, config.source);

	return {
		feature,
		configPath,
		action: created ? "created" : "updated",
		changes: config.changes,
		packageManager: pm,
		dependencies,
		installed: installs,
		steps: [
			// The paths and the commands below are for the folder of neon.ts.
			...(folder === "" ? [] : [`cd ${shellQuote(folder)}`]),
			...(installs || dependencies.length === 0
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

const FEATURE_FIELDS = [
	"template",
	"files",
	"config",
	"dependencies",
	"installed",
	"next_steps",
] as const;

export const printFeature = (
	props: OutputProps,
	result: AddedFeature,
): void => {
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
