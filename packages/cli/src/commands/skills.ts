import type yargs from "yargs";
import { recordCommandSuccessExtras } from "../analytics.js";
import { getAgentDisplayName } from "../init/agents.js";
import { AGENT_SKILLS_SKIP_MESSAGE } from "../init/copy.js";
import { log } from "../log.js";
import { skillsHelpValues, skillsYesHelp } from "../skills/catalog.js";
import {
	lockPath,
	neonSkillsUpdateCommand,
	readLockedSkills,
	refreshSkillsCheckCache,
	type SkillsScope,
	scopeLabel,
	skillsCheckCachePath,
	skillsStatusRows,
} from "../skills/freshness.js";
import { assertSkillsCanRun, resolveSkillsPlan } from "../skills/plan.js";
import {
	assertSkillsNode,
	neonSkillsRetryCommand,
	runSkillsCli,
	SkillsLookupError,
	skillsAddArgs,
	skillsMetadata,
	skillsReleaseAgeFlag,
	skillsUpdateArgs,
	skillsUpdateDetail,
	skillsUpdateHadNothing,
} from "../skills/run.js";
import {
	mappedSkillsAgentNames,
	skillsCliTargets,
	skillsInstallableAgents,
} from "../skills/targets.js";
import { confirmSkillsUpdate } from "../skills/wizard.js";
import type { CommonProps } from "../types.js";
import {
	canPickAgentsInteractively,
	skippableAgentPicker,
} from "../utils/agent_picker.js";
import { noPassthrough } from "../utils/flags.js";
import { helpCsv, helpEpilogue } from "../utils/help_text.js";
import { writer } from "../writer.js";

type SkillsProps = CommonProps & {
	yes?: boolean;
	global?: boolean;
	agent?: string[];
	skill?: string[];
	/** Working directory to detect project agents in / write project-scoped skills into. Defaults to `process.cwd()` (tests, and flows like `bootstrap` that scaffold into a different directory). */
	cwd?: string;
};

type SkillsInstallRow = {
	scope: string;
	skills: string;
	agents: string;
	status: "installed" | "failed";
	error?: string;
};

type SkillsUpdateRow = {
	scope: string;
	status: "updated" | "none" | "failed";
	detail?: string;
	error?: string;
};

const coerceAgents = (value: unknown): string[] => {
	if (value === undefined) return [];
	const list = Array.isArray(value) ? value : [value];
	if (list.length === 0) {
		throw new Error(
			"--agent needs a value. Pass one, or omit the flag entirely.",
		);
	}
	return list.map((item) => {
		if (typeof item !== "string" || item.trim() === "") {
			throw new Error(
				"--agent needs a value. Pass one, or omit the flag entirely.",
			);
		}
		return item;
	});
};

const coerceSkills = (value: unknown): string[] => {
	if (value === undefined) return [];
	const list = Array.isArray(value) ? value : [value];
	if (list.length === 0) {
		throw new Error(
			"--skill needs a value. Pass one, or omit the flag entirely.",
		);
	}
	return list.map((item) => {
		if (typeof item !== "string" || item.trim() === "") {
			throw new Error(
				"--skill needs a value. Pass one, or omit the flag entirely.",
			);
		}
		return item;
	});
};

export const command = "skills";
export const aliases = ["skill"];
export const describe = "Install Neon agent skills into coding agents";

export const builder = (argv: yargs.Argv) =>
	argv
		.usage("$0 skills [command] [options]")
		.command(
			"update",
			"Update installed skills to the latest versions",
			(yargs) =>
				yargs
					.usage("$0 skills update [options]")
					.options({
						yes: {
							describe: "Skip the confirm prompt",
						},
						global: {
							type: "boolean",
							default: false,
							describe:
								"Update user-level skills (skills CLI -g). Default is this directory",
						},
					})
					.example(
						"$0 skills update",
						"Interactive: confirm, then update skills in this directory",
					)
					.example(
						"$0 skills update -y",
						"Update skills in this directory without prompting",
					)
					.example(
						"$0 skills update --global -y",
						"Update user-level skills",
					)
					.strict()
					.hide("agent")
					.hide("skill")
					.check((args) => {
						noPassthrough("skills update")(args);
						const agents = args.agent;
						if (Array.isArray(agents) && agents.length > 0) {
							throw new Error(
								"neon skills update does not take --agent. It refreshes every installed skill in this directory (or --global).",
							);
						}
						const skills = args.skill;
						if (Array.isArray(skills) && skills.length > 0) {
							throw new Error(
								"neon skills update does not take --skill. It refreshes every installed skill in this directory (or --global).",
							);
						}
						return true;
					}),
			(args) => updateHandler(args as unknown as SkillsProps),
		)
		.command(
			"status",
			"Check whether installed Neon skills match their source",
			(yargs) =>
				yargs
					.usage("$0 skills status [options]")
					.options({
						global: {
							type: "boolean",
							default: false,
							describe:
								"Check user-level skills (skills CLI -g). Default is this directory",
						},
					})
					.example(
						"$0 skills status",
						"Neon skills in this directory's skills-lock.json",
					)
					.example(
						"$0 skills status --global",
						"User-level Neon skills",
					)
					.strict()
					.hide("agent")
					.hide("skill")
					.hide("yes")
					.check((args) => {
						noPassthrough("skills status")(args);
						const agents = args.agent;
						const skills = args.skill;
						if (
							(Array.isArray(agents) && agents.length > 0) ||
							(Array.isArray(skills) && skills.length > 0)
						) {
							throw new Error(
								"neon skills status does not take --agent or --skill. It checks every Neon skill in this directory (or --global).",
							);
						}
						return true;
					}),
			(args) =>
				statusHandler(
					args as unknown as SkillsProps & { configDir: string },
				),
		)
		.options({
			yes: {
				alias: "y",
				type: "boolean",
				default: false,
				describe:
					"Skip prompts. Detected agents (project folders, else the host CLI agent). --global uses installed apps, else the host CLI agent",
			},
			global: {
				type: "boolean",
				default: false,
				describe:
					"Install user-level skills (skills CLI -g). Default is this directory",
			},
			agent: {
				alias: "a",
				type: "array",
				string: true,
				describe:
					"Coding agent to install into (repeatable). Skips the agent picker. Values listed below",
				coerce: coerceAgents,
			},
			skill: {
				alias: "s",
				type: "array",
				string: true,
				describe:
					"Skill to install (repeatable). Skips the skill picker. Does not select agents. Values listed below",
				coerce: coerceSkills,
			},
		})
		.example(
			"$0 skills",
			"Interactive: this directory, then agents, then skills",
		)
		.example(
			"$0 skills -y",
			"This directory, detected agents (project folders, else the host CLI agent), the default skills",
		)
		.example(
			"$0 skills -y -s neon -s neon-ai-gateway",
			"Named skills into detected agents",
		)
		.example(
			"$0 skills -s neon -s neon-ai-gateway --agent cursor",
			"Named skills into a named agent",
		)
		.example("$0 skills --global", "Install user-level skills")
		.epilogue(
			helpEpilogue(
				helpCsv("Supported agents", skillsInstallableAgents()),
				"Supported skills, by source repo:",
				skillsHelpValues(),
				skillsYesHelp(),
			),
		)
		.strict()
		.check(noPassthrough("skills"));

export type InstallSkillsOptions = {
	cwd?: string;
	yes?: boolean;
	global?: boolean;
	agents?: readonly string[];
	skills?: readonly string[];
	allowAgentSkip?: boolean;
};

type SkillsInstallFailure = {
	label: string;
	message: string;
	diagnostic?: string;
	skills: readonly string[];
};

export type SkillsInstallOutcome = {
	scope: "project" | "global";
	agents: readonly string[];
	rows: SkillsInstallRow[];
	failed: SkillsInstallFailure[];
};

const failedStep = (error: unknown): string =>
	error instanceof SkillsLookupError
		? "npm config lookup failed"
		: "skills CLI failed";

/**
 * Plans and runs the skills install for every resolved source/invocation. No CLI-only
 * concerns here (no `writer` table, no `recordCommandSuccessExtras`): a caller that only
 * wants the outcome — `neon init` / `neon bootstrap` — gets it without rendering a table.
 */
export const installSkills = async (
	options: InstallSkillsOptions,
): Promise<SkillsInstallOutcome> => {
	assertSkillsNode();
	const cwd = options.cwd ?? process.cwd();
	const yes = options.yes === true;
	const interactive = canPickAgentsInteractively() && !yes;
	const plan = await resolveSkillsPlan({
		global: options.global === true,
		agents: options.agents ?? [],
		skills: options.skills ?? [],
		yes,
		cwd,
		interactive,
		pickAgents: skippableAgentPicker(
			options.allowAgentSkip,
			AGENT_SKILLS_SKIP_MESSAGE,
		),
	});
	const mapped = mappedSkillsAgentNames(plan.agents);
	for (const agent of plan.skipped) {
		log.warning(
			"Skipping %s: no skills mapping.",
			getAgentDisplayName(agent),
		);
	}

	const metadata = skillsMetadata("skills");
	let releaseAge: Promise<string | undefined> | undefined;
	const rows: SkillsInstallRow[] = [];
	const failed: SkillsInstallFailure[] = [];
	const scope = scopeLabel(plan.scope);
	const targets = plan.invocations.flatMap((invocation) =>
		skillsCliTargets({
			skills: invocation.skills,
			agents: mapped,
			global: plan.scope === "global",
			cwd,
		}).map((target) => ({ source: invocation.source, ...target })),
	);
	for (const target of targets) {
		const skills = target.skills.join(", ");
		const args = skillsAddArgs({
			source: target.source,
			skills: target.skills,
			agents: target.agents,
			global: plan.scope === "global",
			metadata,
		});
		try {
			releaseAge ??= skillsReleaseAgeFlag(cwd);
			await runSkillsCli({
				args,
				releaseAge: await releaseAge,
				cwd,
			});
			rows.push({
				scope,
				skills,
				agents: mapped.join(", "),
				status: "installed",
			});
		} catch (error) {
			const message =
				error instanceof Error ? error.message : String(error);
			rows.push({
				scope,
				skills,
				agents: mapped.join(", "),
				status: "failed",
				error: failedStep(error),
			});
			failed.push({
				label: skills,
				message,
				diagnostic:
					error instanceof SkillsLookupError
						? error.diagnostic
						: undefined,
				skills: target.skills,
			});
		}
	}

	return { scope: plan.scope, agents: plan.agents, rows, failed };
};

/** The exact error `neon skills` throws for a failed outcome, or `undefined` on success. */
export const skillsInstallError = (
	outcome: SkillsInstallOutcome,
): Error | undefined => {
	const { failed, rows, scope, agents } = outcome;
	if (failed.length === 0) {
		return undefined;
	}
	const first = failed[0];
	if (first === undefined) {
		return new Error("Failed to install Neon agent skills.");
	}
	const retry = neonSkillsRetryCommand({
		skills: failed.flatMap((row) => row.skills),
		agents,
		global: scope === "global",
	});
	if (
		first.message.includes("needs npx (Node.js)") ||
		first.message.includes("needs Node.js")
	) {
		return new Error(first.message);
	}
	if (failed.length === rows.length) {
		return new Error(`${first.message}\nRetry with: ${retry}`);
	}
	return new Error(
		`Failed to install Neon agent skills for: ${failed.map((row) => row.label).join(", ")}.\n${first.message}\nRetry with: ${retry}`,
	);
};

/** Writes the results table and, on success, the "Wrote ... skills" line. Shared by `neon skills` and any in-process caller that wants the same human output. */
export const reportSkillsInstall = (
	props: Pick<CommonProps, "output">,
	outcome: SkillsInstallOutcome,
): void => {
	const out = writer(props);
	out.write(outcome.rows, {
		fields: ["scope", "skills", "agents", "status", "error"],
		title: "Skills",
	});
	out.end();
	if (outcome.failed.length === 0) {
		log.info(
			outcome.scope === "project"
				? "Wrote skills in this directory."
				: "Wrote user-level skills.",
		);
	} else if (outcome.failed[0]?.diagnostic) {
		log.error(outcome.failed[0].diagnostic);
	}
};

export const handler = async (props: SkillsProps) => {
	const outcome = await installSkills({
		cwd: props.cwd,
		yes: props.yes,
		global: props.global,
		agents: props.agent,
		skills: props.skill,
	});
	reportSkillsInstall(props, outcome);
	const error = skillsInstallError(outcome);
	if (error) {
		throw error;
	}
	recordCommandSuccessExtras({ scope: outcome.scope });
};

const updateHandler = async (props: SkillsProps) => {
	assertSkillsNode();
	const cwd = process.cwd();
	const yes = props.yes === true;
	const interactive = canPickAgentsInteractively() && !yes;
	assertSkillsCanRun({ yes, interactive, action: "update" });
	const scope = props.global === true ? "global" : "project";

	if (interactive) {
		const ok = await confirmSkillsUpdate({ scope });
		if (!ok) {
			log.info("Aborted. Nothing was written.");
			return;
		}
	}

	const rows: SkillsUpdateRow[] = [];
	const args = skillsUpdateArgs({ global: scope === "global" });
	let failure: string | undefined;
	let failureDiagnostic: string | undefined;
	try {
		const result = await runSkillsCli({
			args,
			releaseAge: await skillsReleaseAgeFlag(cwd),
			cwd,
		});
		const output = `${result.stdout}\n${result.stderr}`;
		rows.push({
			scope: scopeLabel(scope),
			status: skillsUpdateHadNothing(output) ? "none" : "updated",
			detail: skillsUpdateDetail(output),
		});
	} catch (error) {
		failure = error instanceof Error ? error.message : String(error);
		failureDiagnostic =
			error instanceof SkillsLookupError ? error.diagnostic : undefined;
		rows.push({
			scope: scopeLabel(scope),
			status: "failed",
			error: failedStep(error),
		});
	}

	const out = writer(props);
	out.write(rows, {
		fields: ["scope", "status", "detail", "error"],
		title: "Skills",
	});
	out.end();

	if (failure !== undefined) {
		if (failureDiagnostic !== undefined) {
			log.error(failureDiagnostic);
		}
		throw new Error(
			failure.includes("needs npx (Node.js)") ||
				failure.includes("needs Node.js")
				? failure
				: `${failure}\nRetry with: ${neonSkillsUpdateCommand(scope)}`,
		);
	}
};

const statusHandler = async (props: SkillsProps & { configDir: string }) => {
	const scope: SkillsScope = props.global === true ? "global" : "project";
	const skills = readLockedSkills(lockPath(scope, process.cwd()), scope);
	const folders =
		skills.length === 0
			? {}
			: await refreshSkillsCheckCache({
					cachePath: skillsCheckCachePath(props.configDir),
					skills,
				});
	const rows = skillsStatusRows(skills, folders);

	const out = writer(props);
	out.write(rows, {
		fields: ["scope", "skill", "status"],
		title: "Skills",
		emptyMessage:
			scope === "project"
				? "No Neon skills in this directory's skills-lock.json. For user-level skills, run: neon skills status --global"
				: "No user-level Neon skills in the skills CLI lock.",
	});
	out.end();

	if (rows.some((row) => row.status === "outdated")) {
		log.info("Update them: %s", neonSkillsUpdateCommand(scope));
	}
};
