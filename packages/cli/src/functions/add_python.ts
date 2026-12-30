import {
	type AppFramework,
	ensureCliPython,
	type FoundApp,
	inspectPythonProject,
	type PythonProjectInspection,
} from "@neon/config-runtime";
import prompts from "prompts";
import { entrypointProblem } from "./entrypoint.js";

export { entrypointProblem };

/**
 * Adding a Python function to neon.ts. The CLI looks at the project once, here, and the
 * developer confirms what it found: deploys and `neon dev` then use exactly what neon.ts
 * says, and never look at the project to guess.
 */

export const FRAMEWORKS = [
	"fastapi",
	"django",
	"starlette",
	"litestar",
	"quart",
	"flask",
	"other",
] as const satisfies readonly (AppFramework | "other")[];
export type FrameworkChoice = (typeof FRAMEWORKS)[number];

const FRAMEWORK_LABELS: Record<FrameworkChoice, string> = {
	fastapi: "FastAPI",
	django: "Django",
	starlette: "Starlette",
	litestar: "Litestar",
	quart: "Quart",
	flask: "Flask (WSGI: wrap it with a2wsgi)",
	other: "Another ASGI app",
};

/** What a framework's projects run before they deploy, proposed as the `build` command. */
const FRAMEWORK_BUILD: Partial<Record<FrameworkChoice, string>> = {
	django: "python manage.py collectstatic --noinput",
};

/** The answers a flag can give instead of a prompt. `build: false` is `--no-build`. */
export type PythonAddFlags = {
	entrypoint?: string | undefined;
	framework?: FrameworkChoice | undefined;
	build?: string | false | undefined;
};

/** Reads a Python project the way {@link inspectPythonProject} does, on some Python 3.14. */
export type PythonInspector = (options: {
	slug: string;
	source: string;
	entrypoint?: string | undefined;
}) => Promise<PythonProjectInspection>;

/** The questions this flow asks. Tests answer them without a terminal. */
export type Prompter = {
	select<T extends string>(
		message: string,
		choices: readonly { title: string; value: T; description?: string }[],
		initial: T,
	): Promise<T>;
	text(
		message: string,
		initial: string,
		validate?: (value: string) => true | string,
	): Promise<string>;
};

export type PythonFunctionPlan = {
	entrypoint: string;
	build?: string;
	framework: FrameworkChoice;
	/** Worth knowing, nothing to fix now. */
	notes: string[];
	/** Something the developer should look at before deploying. */
	warnings: string[];
};

/** Prompts on the terminal. Ctrl-C (an answer of `undefined`) cancels the whole command. */
export const terminalPrompter: Prompter = {
	async select(message, choices, initial) {
		const answer = await prompts({
			type: "select",
			name: "value",
			message,
			choices: choices.map((choice) => ({ ...choice })),
			initial: Math.max(
				0,
				choices.findIndex((choice) => choice.value === initial),
			),
		});
		return answered(answer.value);
	},
	async text(message, initial, validate) {
		const answer = await prompts({
			type: "text",
			name: "value",
			message,
			initial,
			...(validate ? { validate } : {}),
		});
		return answered(answer.value);
	},
};

/** The developer cancelled a question (Ctrl-C or Esc). A choice, not a failure. */
export class PromptCancelled extends Error {
	constructor() {
		super("Cancelled; nothing was written.");
		this.name = "PromptCancelled";
	}
}

const answered = <T>(value: T | undefined): T => {
	if (value === undefined) throw new PromptCancelled();
	return value;
};

/**
 * Decide a Python function's `entrypoint` and `build`, from what the project looks like,
 * the flags, and (in a terminal) the developer's answers. Without a `prompter` every
 * answer comes from a flag or from what was found, and a question with neither fails with
 * the flag to pass.
 */
export async function planPythonFunction(options: {
	slug: string;
	/** The project directory, as an absolute path. */
	source: string;
	/** How to show `source` in messages, such as `./api`. */
	shown: string;
	flags: PythonAddFlags;
	prompter?: Prompter | undefined;
	/** Defaults to {@link inspectPythonProject} on the CLI's own Python 3.14. */
	inspect?: (entrypoint?: string) => Promise<PythonProjectInspection>;
	/** Shown before the CLI downloads its Python tools, which happens once per machine. */
	onDownload?: () => void;
}): Promise<PythonFunctionPlan> {
	const { flags, prompter, shown } = options;
	const inspect = options.inspect ?? defaultInspect(options);
	const notes: string[] = [];
	const warnings: string[] = [];

	if (flags.entrypoint !== undefined) {
		const problem = entrypointProblem(flags.entrypoint);
		if (problem) throw new Error(`--entrypoint ${problem}`);
	}
	const inspection = await inspect(flags.entrypoint);
	const found = foundApp(inspection);

	const detected: FrameworkChoice | undefined = found
		? (found.framework?.name ?? "other")
		: undefined;
	let framework = flags.framework ?? detected ?? "other";
	if (prompter && flags.framework === undefined) {
		framework = await prompter.select(
			"Framework",
			frameworkChoices(found, detected, options.source),
			framework,
		);
	}

	let entrypoint = flags.entrypoint ?? found?.app;
	let final = inspection;
	if (prompter && flags.entrypoint === undefined) {
		const answer = await prompter.text(
			found
				? "App entrypoint (module:attr)"
				: `App entrypoint (module:attr). ${notFound(inspection)}`,
			found?.app ?? "",
			(value) => {
				const problem = entrypointProblem(value.trim());
				return problem === undefined
					? true
					: `The entrypoint ${problem}`;
			},
		);
		entrypoint = answer.trim();
		if (entrypoint !== found?.app) final = await inspect(entrypoint);
	}
	if (entrypoint === undefined) {
		throw new Error(
			`${notFound(inspection)}\nName the app with --entrypoint module:attr.`,
		);
	}
	// One found in the project (`[tool.fastapi] entrypoint`) wasn't checked against what
	// neon.ts accepts, and neon.ts would stop loading if it is written as is.
	const problem = entrypointProblem(entrypoint);
	if (problem) {
		throw new Error(
			`The project's app is ${entrypoint}, but neon.ts can't use it: the entrypoint ${problem}\nName the app with --entrypoint module:attr.`,
		);
	}
	if (!foundApp(final)) {
		warnings.push(
			`Couldn't confirm the entrypoint ${entrypoint}: ${notFound(final)}\nIt is written as given. If it's wrong, the first request fails with the runtime's load error.`,
		);
	}
	if (final.wsgiWarning) warnings.push(final.wsgiWarning);

	const proposed = FRAMEWORK_BUILD[framework];
	let build = flags.build === false ? undefined : (flags.build ?? proposed);
	if (prompter && flags.build === undefined) {
		// A text prompt answers an empty input with its initial value, so a proposed command
		// is a choice, and "none" can really be chosen.
		const choice =
			proposed === undefined
				? "other"
				: await prompter.select(
						"Build command, run before each deploy",
						[
							{ title: proposed, value: "proposed" },
							{ title: "None", value: "none" },
							{ title: "Something else", value: "other" },
						] as const,
						"proposed",
					);
		if (choice === "other") {
			const answer = await prompter.text(
				"Build command, run before each deploy (empty for none)",
				"",
			);
			build = answer.trim() === "" ? undefined : answer.trim();
		} else {
			build = choice === "proposed" ? proposed : undefined;
		}
	}
	if (build?.includes("collectstatic")) {
		notes.push(
			'collectstatic needs STATIC_ROOT in the project\'s settings, for example STATIC_ROOT = BASE_DIR / "staticfiles".',
		);
	}
	if ("missing" in inspection.lock) {
		notes.push(
			`No uv.lock yet: run \`uv lock\` in ${shown} (or at its uv workspace root) before deploying.`,
		);
	}
	return {
		entrypoint,
		...(build !== undefined ? { build } : {}),
		framework,
		notes,
		warnings,
	};
}

const foundApp = (inspection: PythonProjectInspection): FoundApp | undefined =>
	"error" in inspection.app ? undefined : inspection.app;

const notFound = (inspection: PythonProjectInspection): string =>
	"error" in inspection.app ? inspection.app.error : "";

/** The framework picker, with the one that was found first and saying where. */
const frameworkChoices = (
	found: FoundApp | undefined,
	detected: FrameworkChoice | undefined,
	source: string,
) => {
	const where = found?.framework
		? `found in ${relativeTo(source, found.framework.file)}, line ${found.framework.line}`
		: undefined;
	const ordered = detected
		? [detected, ...FRAMEWORKS.filter((name) => name !== detected)]
		: [...FRAMEWORKS];
	return ordered.map((value) => ({
		title: FRAMEWORK_LABELS[value],
		value,
		...(value === detected && where ? { description: where } : {}),
	}));
};

const relativeTo = (root: string, path: string): string =>
	path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path;

const defaultInspect = (options: {
	slug: string;
	source: string;
	onDownload?: () => void;
}) => {
	let python: Promise<string> | undefined;
	return async (entrypoint?: string) => {
		python ??= ensureCliPython({
			uvOverride: process.env.NEON_UV,
			...(options.onDownload ? { onDownload: options.onDownload } : {}),
		});
		return inspectPythonProject({
			slug: options.slug,
			source: options.source,
			python: await python,
			entrypoint,
		});
	};
};
