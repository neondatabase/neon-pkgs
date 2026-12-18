import { execa } from "execa";

import pkg from "../pkg.js";
import {
	NpmReleaseAgeError,
	npxReleaseAgeFlag,
} from "../utils/npm_release_age.js";
import { missingNpxMessage } from "../utils/package_manager.js";

const TELEMETRY_BLOCKERS = ["DISABLE_TELEMETRY", "DO_NOT_TRACK"] as const;
/**
 * `npm exec --package=…` and `npm exec -c …` export these to the process they start. Our nested
 * `npx` inherits them: `package` turns `skills@latest` into a literal command, and `call` makes
 * it refuse positional arguments.
 */
const PARENT_NPM_EXEC = ["NPM_CONFIG_PACKAGE", "NPM_CONFIG_CALL"];
/**
 * The skills CLI's git wrapper refuses to run when the environment configures any key containing
 * `core.fsmonitor`, and GitHub Copilot CLI exports `core.fsmonitor=false` to every command. Only
 * that key is dropped: other git config in the environment, such as `core.autocrlf`, applies to
 * the skills CLI's clones.
 */
const REFUSED_GIT_CONFIG_KEY = "core.fsmonitor";

const dropRefusedGitConfig = (env: NodeJS.ProcessEnv): void => {
	const count = Number(env.GIT_CONFIG_COUNT);
	if (!Number.isInteger(count) || count <= 0) {
		return;
	}
	const kept: [string | undefined, string | undefined][] = [];
	for (let i = 0; i < count; i += 1) {
		const key = env[`GIT_CONFIG_KEY_${i}`];
		if (!key?.trim().toLowerCase().includes(REFUSED_GIT_CONFIG_KEY)) {
			kept.push([key, env[`GIT_CONFIG_VALUE_${i}`]]);
		}
	}
	if (kept.length === count) {
		return;
	}
	for (let i = 0; i < count; i += 1) {
		delete env[`GIT_CONFIG_KEY_${i}`];
		delete env[`GIT_CONFIG_VALUE_${i}`];
	}
	kept.forEach(([key, value], i) => {
		env[`GIT_CONFIG_KEY_${i}`] = key;
		env[`GIT_CONFIG_VALUE_${i}`] = value;
	});
	env.GIT_CONFIG_COUNT = String(kept.length);
};

export type SkillsMetadataCommand = "skills" | "template";

export const skillsMetadata = (command: SkillsMetadataCommand): string =>
	JSON.stringify({
		origin: "neon-cli",
		command,
		version: pkg.version,
	});

export const skillsChildEnv = (
	base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv => {
	const env = { ...base };
	// Neon already telemeters this command. The skills CLI still needs its
	// own install ping, so drop the blockers a parent shell may have set.
	for (const key of TELEMETRY_BLOCKERS) {
		delete env[key];
	}
	for (const key of Object.keys(env)) {
		const upper = key.toUpperCase();
		if (upper === "NEON_API_KEY" || PARENT_NPM_EXEC.includes(upper)) {
			delete env[key];
		}
	}
	dropRefusedGitConfig(env);
	return env;
};

export const SKILLS_MIN_NODE = "22.20.0";

const nodeParts = (version: string): [number, number, number] => {
	const [major, minor, patch] = version
		.replace(/^v/, "")
		.split(".")
		.map((part) => Number.parseInt(part, 10));
	return [
		Number.isInteger(major) ? major : 0,
		Number.isInteger(minor) ? minor : 0,
		Number.isInteger(patch) ? patch : 0,
	];
};

export const nodeMeetsMinimum = (current: string, minimum: string): boolean => {
	const left = nodeParts(current);
	const right = nodeParts(minimum);
	for (let i = 0; i < 3; i += 1) {
		const a = left[i];
		const b = right[i];
		if (a === undefined || b === undefined) {
			return false;
		}
		if (a !== b) {
			return a > b;
		}
	}
	return true;
};

export const skillsNodeError = (
	version = process.version,
): Error | undefined =>
	nodeMeetsMinimum(version, SKILLS_MIN_NODE)
		? undefined
		: new Error(
				`neon skills needs Node.js ${SKILLS_MIN_NODE} or newer to run the skills CLI. This process is Node.js ${version.replace(/^v/, "")}. Upgrade Node.js, then retry.`,
			);

export const assertSkillsNode = (version = process.version): void => {
	const error = skillsNodeError(version);
	if (error) {
		throw error;
	}
};

/** A bare `skills` makes npx run any copy already installed globally or cached, however old. */
const SKILLS_PACKAGE = "skills@latest";

export const skillsAddArgs = (options: {
	source: string;
	skills: readonly string[];
	agents: readonly string[];
	global: boolean;
	metadata: string;
}): string[] => {
	if (options.skills.length === 0) {
		throw new Error("skills add needs at least one --skill.");
	}
	const args = ["add", options.source];
	for (const skill of options.skills) {
		args.push("--skill", skill);
	}
	for (const agent of options.agents) {
		args.push("--agent", agent);
	}
	if (options.global) {
		args.push("-g");
	}
	args.push("-y", "--metadata", options.metadata);
	return args;
};

export const neonSkillsRetryCommand = (options: {
	skills: readonly string[];
	agents: readonly string[];
	global: boolean;
}): string => {
	const args = ["skills"];
	for (const skill of options.skills) {
		args.push("-s", skill);
	}
	for (const agent of options.agents) {
		args.push("--agent", agent);
	}
	if (options.global) {
		args.push("--global");
	}
	args.push("-y");
	return `neon ${args.map(quoteNpxArg).join(" ")}`;
};

export const quoteNpxArg = (part: string): string =>
	/[\s"'\\*]/.test(part) ? `'${part.replace(/'/g, `'\\''`)}'` : part;

export const npxCommand = (args: readonly string[]): string =>
	`npx ${args.map(quoteNpxArg).join(" ")}`;

const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;
const UPDATE_BANNER = /^Checking for skill updates/i;
const UPDATE_NOTHING =
	/No (?:project|global) skills (?:to update|to check|tracked in lock file|can be updated in place)|All (?:project|global) skills are up to date/i;
const UPDATE_RESULT =
	/No (?:project|global) skills (?:to update|to check|tracked in lock file|can be updated in place)\.?|All (?:project|global) skills are up to date|(?:✓\s*)?Updated \d+ skills?(?:\(s\))?|(?:✗\s*)?Failed to update \d+ skills?(?:\(s\))?/i;

const stripAnsi = (text: string): string =>
	text.replace(ANSI, "").replace(/\r/g, "");

export const skillsUpdateHadNothing = (output: string): boolean =>
	UPDATE_NOTHING.test(stripAnsi(output));

export const skillsUpdateDetail = (output: string): string | undefined => {
	const text = stripAnsi(output);
	let last: string | undefined;
	for (const line of text.split("\n")) {
		const trimmed = line.trim();
		if (UPDATE_RESULT.test(trimmed)) {
			last = trimmed;
		}
	}
	if (last !== undefined) {
		return last;
	}
	for (const line of text.split("\n").reverse()) {
		const trimmed = line.trim();
		if (trimmed.length === 0 || UPDATE_BANNER.test(trimmed)) {
			continue;
		}
		return trimmed;
	}
	return undefined;
};

export const skillsUpdateArgs = (options: { global: boolean }): string[] => [
	"update",
	options.global ? "-g" : "-p",
	"-y",
];

/**
 * The skills CLI clones `neondatabase/*` sources with Git, but it already downloads some GitHub
 * owners' skills without Git, so a missing git is reported from its failure instead of checked
 * before it runs.
 */
const SKILLS_GIT_MISSING =
	'Downloading Neon skills needs Git, and "git" was not found on PATH. Install Git (https://git-scm.com/downloads) or add it to PATH, then retry.';

export type SkillsRunResult = {
	stdout: string;
	stderr: string;
};

/** npm's release settings could not be read, so the skills CLI did not run. */
export class SkillsLookupError extends Error {
	readonly diagnostic: string | undefined;

	constructor(message: string, diagnostic?: string) {
		super(message);
		this.name = "SkillsLookupError";
		this.diagnostic = diagnostic;
	}
}

/**
 * The npx flag for the skills CLI run (`--before=<date>` or `--min-release-age=7`): releases at
 * least 7 days old, for the skills CLI and every dependency npx installs with it, so registries
 * and proxies that refuse newer tarballs still serve the install. `undefined` when npx needs
 * none (see `releaseAgeFlag`).
 */
export const skillsReleaseAgeFlag = async (
	cwd: string,
): Promise<string | undefined> => {
	try {
		return await npxReleaseAgeFlag({ cwd, env: skillsChildEnv() });
	} catch (error) {
		if (isCommandMissing(error)) {
			throw new Error(missingNpxMessage("neon skills", "skills CLI"));
		}
		if (error instanceof NpmReleaseAgeError) {
			throw new SkillsLookupError(error.message, error.diagnostic);
		}
		throw new SkillsLookupError(
			"Could not read npm's release settings.",
			error instanceof Error ? error.message : String(error),
		);
	}
};

/** Runs `npx -y [<releaseAge>] skills@latest <args>`. */
export const runSkillsCli = async (options: {
	args: readonly string[];
	releaseAge: string | undefined;
	cwd: string;
	env?: NodeJS.ProcessEnv;
}): Promise<SkillsRunResult> => {
	assertSkillsNode();
	const args = [
		"-y",
		...(options.releaseAge === undefined ? [] : [options.releaseAge]),
		SKILLS_PACKAGE,
		...options.args,
	];
	try {
		const result = await execa("npx", args, {
			cwd: options.cwd,
			env: options.env ?? skillsChildEnv(),
			// extendEnv would copy DISABLE_TELEMETRY / DO_NOT_TRACK back in.
			extendEnv: false,
			stdio: "pipe",
			timeout: 120_000,
		});
		return { stdout: result.stdout, stderr: result.stderr };
	} catch (error) {
		if (isCommandMissing(error)) {
			throw new Error(missingNpxMessage("neon skills", "skills CLI"));
		}
		if (isExecaFailure(error)) {
			const childOut = [error.stderr, error.stdout]
				.filter((part) => typeof part === "string" && part.length > 0)
				.join("\n");
			if (childOut.includes("spawn git ENOENT")) {
				throw new Error(SKILLS_GIT_MISSING);
			}
			const detail = childOut.length > 0 ? childOut : error.shortMessage;
			throw new Error(
				detail.length > 0
					? `skills CLI failed:\n${detail}`
					: "skills CLI failed.",
			);
		}
		throw error;
	}
};

const isCommandMissing = (error: unknown): boolean =>
	typeof error === "object" &&
	error !== null &&
	"code" in error &&
	error.code === "ENOENT";

const isExecaFailure = (
	error: unknown,
): error is {
	stderr: string;
	stdout: string;
	shortMessage: string;
} =>
	typeof error === "object" &&
	error !== null &&
	"shortMessage" in error &&
	typeof error.shortMessage === "string";
