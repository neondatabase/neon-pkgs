import type yargs from "yargs";
import {
	FRAMEWORKS,
	type FrameworkChoice,
	type PythonAddFlags,
} from "../functions/add_python.js";
import type { ConfigAddProps, ConfigAddTarget } from "./config.js";

/**
 * The flags of `neon config add`'s sub-commands, apart from `config.ts` so that
 * `neon functions new` can share them without loading the rest of `neon config`.
 */

/**
 * Options every `config add` sub-command takes. `--project-id` and `--branch` are inherited
 * from `config` but mean nothing to a command that never leaves the working tree, so they are
 * hidden from its help.
 */
export const addSharedOptions = (yargs: yargs.Argv) =>
	yargs
		// A misspelled flag such as `--src` for `--source` otherwise falls through silently and
		// the command declares something other than what was asked for.
		.strict()
		.options({
			"project-id": { hidden: true },
			branch: { hidden: true },
			config: {
				describe:
					"Path to the neon.ts to edit (defaults to the neon.ts next to .neon, or in cwd without one; created there when missing)",
				type: "string",
			},
			install: {
				describe:
					"Install @neon/config and @neon/env when creating neon.ts (a Python function needs neither). " +
					"On by default; use --no-install to just print the command.",
				type: "boolean",
				default: true,
			},
		});

/** The `config add` props for a sub-command's parsed flags. */
export const addProps = (
	args: Pick<ConfigAddProps, "config" | "install" | "run" | "contextFile">,
	target: ConfigAddTarget,
): ConfigAddProps => ({
	target,
	install: args.install,
	...(args.run !== undefined ? { run: args.run } : {}),
	...(args.config !== undefined ? { config: args.config } : {}),
	...(args.contextFile !== undefined
		? { contextFile: args.contextFile }
		: {}),
});

/**
 * `config add function`. Every question it can ask about a directory source has a flag, so it
 * also runs without a terminal.
 */
export const functionAddBuilder = (yargs: yargs.Argv) =>
	ownFunctionOptions(addSharedOptions(yargs))
		.example(
			"$0 config add function sendemail",
			"Creates functions/sendemail.ts and declares it",
		)
		.example(
			"$0 config add function sendemail --source src/send.ts",
			"Declares an existing handler",
		)
		.example(
			"$0 config add function api --source ./api",
			"Declares the Python project in ./api, asking to confirm its app and build",
		)
		.example(
			"$0 config add function site --source ./site -y",
			"Takes what the CLI finds (for Django: mysite.asgi:application and collectstatic)",
		)
		.positional("slug", {
			describe: "Function slug: 1-20 lowercase letters and digits",
			type: "string",
			demandOption: true,
		});

/** What describes a function of your own, for `config add function` and `functions new`. */
export const ownFunctionOptions = <T>(yargs: yargs.Argv<T>) =>
	yargs.options({
		name: {
			describe: "Display name. Defaults to the slug",
			type: "string",
		},
		source: {
			describe:
				"Handler file or source directory, relative to neon.ts. A file defaults to functions/<slug>.ts and is created when missing. " +
				"A directory is a Node project (with index.ts, index.js or index.mjs) or a Python uv project (with pyproject.toml)",
			type: "string",
		},
		runtime: {
			describe:
				"Runtime of a directory source. Without it a terminal asks, proposing what the directory looks like",
			type: "string",
			choices: ["nodejs24", "python314"] as const,
		},
		entrypoint: {
			describe:
				"Python: the ASGI app as module:attr. Without it the CLI looks for the app and a terminal asks to confirm",
			type: "string",
		},
		framework: {
			describe:
				"Python: the app's framework, which proposes the build command (django: collectstatic). Without it the CLI recognises it and a terminal asks to confirm",
			type: "string",
			choices: FRAMEWORKS,
		},
		build: {
			describe:
				"Python: a shell command run before each deploy, written to neon.ts. --no-build writes none",
			type: "string",
		},
		yes: {
			alias: ["y", "default"],
			describe:
				"Don't ask: take what the CLI finds, or fail naming the flag to pass",
			type: "boolean",
		},
	});

export const functionAddHandler = async (
	args: {
		slug: string;
		name?: string | undefined;
		source?: string | undefined;
		runtime?: "nodejs24" | "python314" | undefined;
		entrypoint?: string | undefined;
		framework?: FrameworkChoice | undefined;
		build?: string | boolean | undefined;
		yes?: boolean | undefined;
	} & Pick<ConfigAddProps, "config" | "install" | "run" | "contextFile">,
) => {
	const python: PythonAddFlags = {
		...(args.entrypoint !== undefined
			? { entrypoint: args.entrypoint }
			: {}),
		...(args.framework !== undefined ? { framework: args.framework } : {}),
		// `--no-build` arrives as false. A bare `--build` means nothing, so it is refused.
		...(args.build === false
			? { build: false as const }
			: typeof args.build === "string"
				? { build: args.build.trim() }
				: {}),
	};
	// neon.ts refuses a blank build command, so it is never written.
	if (
		args.build === true ||
		(typeof args.build === "string" && args.build.trim() === "")
	) {
		throw new Error(
			'--build needs a command, such as --build "npm run build". Use --no-build for none.',
		);
	}
	// Loaded here, not at the top, so `neon functions` doesn't load all of `neon config`.
	const { addToConfig } = await import("./config.js");
	return addToConfig({
		...addProps(args, {
			kind: "function",
			slug: args.slug,
			...(args.name !== undefined ? { name: args.name } : {}),
			...(args.source !== undefined ? { source: args.source } : {}),
			...(args.runtime !== undefined ? { runtime: args.runtime } : {}),
			...(Object.keys(python).length > 0 ? { python } : {}),
		}),
		...(args.yes === true ? { yes: true } : {}),
	});
};
