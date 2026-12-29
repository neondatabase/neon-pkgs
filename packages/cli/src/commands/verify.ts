import { dirname, resolve } from "node:path";
import type yargs from "yargs";
import { currentContextFile, readContextFile } from "../context.js";
import { log } from "../log.js";
import type { CommonProps } from "../types.js";
import { announceTargetBranch } from "../utils/branch_notice.js";
import { commandLine, getCliName, quoteFlagValue } from "../utils/cli_name.js";
import {
	fillSingleProject,
	listAllProjectBranches,
	type ResolvedBranchRef,
	refOfListed,
	resolveBranchRef,
} from "../utils/enrichers.js";
import { helpEpilogue } from "../utils/help_text.js";
import type { MigratedBranch } from "../verify/rehearse.js";
import {
	type Check,
	EXIT_CODES,
	formatChecks,
	reportOf,
} from "../verify/report.js";
import { writer } from "../writer.js";

type VerifyProps = CommonProps & {
	projectId: string;
	branch?: string;
	migration: boolean;
	inPlace: boolean;
	force: boolean;
	migrations?: string;
	maxBlocked: number;
	acceptBreaking?: string[];
	databaseName?: string;
	roleName?: string;
	configDir?: string;
	"--"?: string[];
};

export const command = "verify";
export const describe =
	"Check the project's migrations, types and tests on a temporary branch";

const DURATION = /^(\d+)(ms|s)$/;

export const builder = (argv: yargs.Argv) =>
	argv
		.usage("$0 verify [options] [-- command]")
		.options({
			migration: {
				describe:
					"Only apply the pending migrations and report how long each one blocks writes and what it breaks for the version that is deployed. Skips the type check and tests",
				type: "boolean",
				default: false,
			},
			"in-place": {
				describe:
					"Run the type check and tests, or the command after --, on the linked branch itself, without the migrations. Refused on the project's default branch and on a protected one",
				type: "boolean",
				default: false,
			},
			force: {
				describe:
					"With --in-place, also run on the default branch, whose data the tests can change. A protected branch stays refused",
				type: "boolean",
				default: false,
			},
			// The default. Deploy scripts of apps made from a Neon template pass it.
			"temporary-branch": { type: "boolean", hidden: true },
			migrations: {
				describe:
					"Directory of migrations, for a project without drizzle.config.ts. Without a Drizzle journal, every .sql file in it counts as pending, in name order, so name a directory that holds only the unapplied ones",
				type: "string",
			},
			"max-blocked": {
				describe:
					"Longest time a migration may block writes to a table, such as 500ms or 2s",
				type: "string",
				default: "1s",
				coerce: (value: string): number => {
					const [, amount, unit] = DURATION.exec(value) ?? [];
					if (amount === undefined) {
						throw new Error(
							"--max-blocked needs a duration such as 500ms or 2s.",
						);
					}
					return Number(amount) * (unit === "s" ? 1000 : 1);
				},
			},
			"accept-breaking": {
				describe:
					"Name of a migration that may break the deployed version, such as the last step of a planned change. Repeat it to name several",
				type: "string",
				array: true,
				nargs: 1,
			},
			"project-id": {
				describe: "Project ID (default: .neon, else NEON_PROJECT_ID)",
				type: "string",
			},
			branch: {
				describe: "Branch ID or name (default: the linked branch)",
				type: "string",
				// Before .neon fills in the linked branch, which an unset variable did not mean.
				coerce: (value: string): string => {
					if (value === "") {
						throw new Error(
							"--branch needs the name or ID of a branch.",
						);
					}
					return value;
				},
			},
			"database-name": {
				describe:
					"Database to migrate. Needed when the branch has several",
				type: "string",
			},
			"role-name": {
				describe:
					"Role that applies the migrations. Needed when the branch has several",
				type: "string",
			},
		})
		.example(
			"$0 verify",
			"Check the migrations, types and tests on a temporary child of the linked branch",
		)
		.example("$0 verify --migration", "Check only the pending migrations")
		.example(
			"$0 verify -- npm run check",
			"Check the migrations, then run a script of the project instead of the type check and tests",
		)
		.example(
			"$0 verify --in-place --branch dev",
			"Run the type check and tests on the branch dev itself",
		)
		.epilogue(
			helpEpilogue(
				"The checks get the variables of the branch they run on, and a variable found to lead to another Neon branch gets a value that can't connect. Tests that don't use these variables still reach the branch they name, such as with a connection string in the code, a dotenv file loaded with override, a runner that reads .env or .dev.vars itself, or the Neon CLI.\n\n Exits 0 when every check passed, 1 when one failed or the command could not run, and 2 when none failed and at least one was inconclusive.",
			),
		)
		.check((args) => {
			if (args.migrations === "") {
				throw new Error("--migrations needs a directory.");
			}
			if (args.migration && args["--"] !== undefined) {
				throw new Error(
					"--migration runs no command. Leave it out to run one on the migrated branch.",
				);
			}
			if (args.force && !args["in-place"]) {
				throw new Error(
					"--force needs --in-place. Without it, nothing runs on the default branch.",
				);
			}
			const ignored = [
				"temporary-branch",
				"migration",
				"migrations",
				"accept-breaking",
				"database-name",
				"role-name",
			].find((option) => args["in-place"] && args[option]);
			if (ignored) {
				throw new Error(
					`--in-place applies no migrations and creates no branch, so it can't be used with --${ignored}.`,
				);
			}
			return true;
		})
		.strict()
		.middleware(fillSingleProject as never);

export const handler = async (props: VerifyProps): Promise<void> => {
	if (!props.branch) {
		throw new Error(
			`No linked branch. Run \`${getCliName()} link\`, or pass --branch.`,
		);
	}
	if (props["--"] !== undefined) {
		const { assertCommandExists } = await import(
			"../verify/project_checks.js"
		);
		assertCommandExists(props["--"]);
	}
	if (!props.migration) {
		const { assertBunVersion, mayRunBun } = await loadProjectChecks();
		const cwd = process.cwd();
		if (mayRunBun(cwd, props["--"])) {
			await assertBunVersion(cwd, props["--"]);
		}
	}
	const branch = await resolveBranchRef(props);
	const checks = props.inPlace
		? await checkInPlace(props, branch)
		: await rehearse(props, branch);

	const report = reportOf(checks);
	if (props.output === "json" || props.output === "yaml") {
		writer(props).end(report, { fields: ["status"] });
	} else {
		writer(props).text(
			checks.length === 0
				? "No pending migrations.\n"
				: formatChecks(checks, props.maxBlocked),
		);
	}
	process.exitCode = EXIT_CODES[report.status];
};

const rehearse = async (
	props: VerifyProps,
	branch: ResolvedBranchRef,
): Promise<Check[]> => {
	const [{ rehearsePendingMigrations }, { Interrupted }] = await Promise.all([
		import("../verify/rehearse.js"),
		import("../verify/rehearsal_branch.js"),
	]);
	try {
		return await rehearsePendingMigrations(
			props,
			branch,
			{
				maxBlockedMs: props.maxBlocked,
				acceptBreaking: props.acceptBreaking ?? [],
			},
			props.migration
				? undefined
				: (migrated, signal) =>
						checkOnTemporaryBranch(props, branch, migrated, signal),
		);
	} catch (error) {
		if (!(error instanceof Interrupted)) throw error;
		log.error(error.message);
		process.exit(error.exitCode);
	}
};

/** Asks for the branch itself, so that anything but a clear answer refuses. */
const assertMayWrite = async (
	props: VerifyProps,
	branchId: string,
): Promise<void> => {
	const { branch } = (
		await props.apiClient.getProjectBranch(props.projectId, branchId)
	).data;
	const isProtected = branch.protected !== false;
	const isDefault = branch.default !== false;
	if (!isProtected && (!isDefault || props.force)) return;
	// What the printed commands find by themselves, also when --context-file named another one.
	const linked = readContextFile(currentContextFile()).projectId;
	const command = (options: string) =>
		[
			commandLine(`verify${options}`, [
				[
					"--project-id",
					linked === props.projectId ? undefined : props.projectId,
				],
				["--branch", branch.name],
			]),
			...(isProtected || options === "" ? [] : ["--force"]),
			...(props["--"] ? ["--", ...props["--"].map(quoteFlagValue)] : []),
		].join(" ");
	// Error telemetry sends the text of an error, so the name stays out of it.
	log.info(
		"%s (%s) is %s.",
		branch.name,
		branch.id,
		isProtected ? "protected" : "the project's default branch",
	);
	log.info("To run the checks on a temporary copy of it:\n  %s", command(""));
	if (isProtected) {
		throw new Error(
			"The tests could change the data of a protected branch. Nothing was run. --force does not allow it either.",
		);
	}
	log.info(
		"To run them on %s itself, where they can change its data:\n  %s",
		branch.name,
		command(" --in-place"),
	);
	throw new Error(
		"The tests could change the data of the default branch. Nothing was run.",
	);
};

const checkInPlace = async (
	props: VerifyProps,
	branch: ResolvedBranchRef,
): Promise<Check[]> => {
	const { branchId } = branch;
	await assertMayWrite(props, branchId);
	const {
		captureShellEnv,
		devEnvContext,
		loadDevEnvFiles,
		reportDevCredential,
		resolveNeonEnvVars,
	} = await loadProjectChecks();
	const cwd = process.cwd();
	const shellEnv = captureShellEnv();
	loadDevEnvFiles(props, cwd);
	const policy = await loadPolicy(props, branch);
	const [{ vars, credential }, { data }] = await Promise.all([
		resolveNeonEnvVars({
			...devEnvContext(props, branchId, cwd, shellEnv),
			policy: policy.config,
			// A deploy may follow this command, so neon.ts can be ahead of the branch.
			skipUndeployed: true,
		}),
		props.apiClient.listProjectBranchEndpoints(props.projectId, branchId),
	]);
	reportDevCredential(credential);
	announceTargetBranch(props, branch, "Running checks against");
	return runIsolated(props, {
		branchId,
		vars,
		shellEnv,
		envFiles: policy.envFiles,
		computes: data.endpoints.map(({ id }) => id),
	});
};

const loadProjectChecks = async () => {
	const [dev, { staleBranchKeys }, { resolveNeonEnvVars }, checks, bun] =
		await Promise.all([
			import("./dev.js"),
			import("./env.js"),
			import("../dev/env.js"),
			import("../verify/project_checks.js"),
			import("../verify/bun.js"),
		]);
	return {
		...dev,
		staleBranchKeys,
		resolveNeonEnvVars,
		...checks,
		...bun,
	};
};

/** The project's neon.ts, and the files that `neon env pull` writes because of it, for any branch. */
const loadPolicy = async (props: VerifyProps, branch: ResolvedBranchRef) => {
	const [{ loadNeonConfig }, { listedEnvFiles }] = await Promise.all([
		import("../dev/env.js"),
		import("./env.js"),
	]);
	const { contextFile } = props;
	const policy = await loadNeonConfig({ cwd: process.cwd(), contextFile });
	if (policy === null) return { config: null, envFiles: [] };
	const branches =
		typeof policy.config.envFiles === "function"
			? (
					await listAllProjectBranches(
						props.apiClient,
						props.projectId,
					)
				).map(refOfListed)
			: [branch];
	const listed = await Promise.all(
		branches.map((ref) => listedEnvFiles(props, policy, ref, false)),
	).catch((error: unknown) => {
		// Its text names the branch, and error telemetry would send it.
		log.info("%s", error instanceof Error ? error.message : String(error));
		throw new Error("Can't evaluate envFiles in neon.ts for every branch.");
	});
	return {
		config: policy.config,
		envFiles: listed.flatMap((files) =>
			(files?.entries ?? []).map((entry) =>
				resolve(dirname(policy.resolvedPath), entry),
			),
		),
	};
};

const checkOnTemporaryBranch = async (
	props: VerifyProps,
	linked: ResolvedBranchRef,
	branch: MigratedBranch,
	signal: AbortSignal,
): Promise<Check[]> => {
	const [
		{ captureShellEnv, devEnvContext, loadDevEnvFiles, resolveNeonEnvVars },
		{ withConnection },
		{ untilAborted },
		{ fromSdkError, getNeonClient },
	] = await Promise.all([
		loadProjectChecks(),
		import("../verify/isolated_vars.js"),
		import("../verify/rehearsal_branch.js"),
		import("../neon_client.js"),
	]);
	const { branchId, connection, inheritedPassword } = branch;
	const cwd = process.cwd();
	const shellEnv = captureShellEnv();
	loadDevEnvFiles(props, cwd);
	const prepare = async () => {
		const { databaseName } = props;
		const databases =
			databaseName === undefined
				? []
				: (
						await props.apiClient.listProjectBranchDatabases(
							props.projectId,
							branchId,
						)
					).data.databases;
		// With a neondb it needs no choice, and then the Data API is read from that database.
		const mustChoose = databases.every(({ name }) => name !== "neondb");
		const policy = await loadPolicy(props, linked);
		const { vars } = await resolveNeonEnvVars({
			...devEnvContext(props, branchId, cwd, shellEnv),
			policy: policy.config,
			...(props.roleName ? { roleName: props.roleName } : {}),
			...(databaseName && mustChoose ? { databaseName } : {}),
			// Nothing of the linked branch is reused, or revoked because this branch replaces it.
			env: {},
			skipUndeployed: true,
		});
		if (vars.NEON_AUTH_BASE_URL !== undefined) {
			const { auth } = getNeonClient(props);
			const target = { projectId: props.projectId, branchId };
			const adjust = async () => {
				// Tests sign in from localhost, which the settings copied from the linked branch can refuse.
				await auth.allowLocalhost.update({
					...target,
					allow_localhost: true,
				});
				// Also copied, and it calls the app that runs on the linked branch.
				if ((await auth.webhooks.get(target)).enabled) {
					await auth.webhooks.update({ ...target, enabled: false });
					log.info(
						"Turned off the Neon Auth webhook on the temporary branch.",
					);
				}
			};
			await adjust().catch((error: unknown) => {
				throw fromSdkError(error, props.apiHost);
			});
		}
		return {
			vars: withConnection(vars, connection),
			envFiles: policy.envFiles,
		};
	};
	const prepared = await untilAborted(signal, prepare());
	return runIsolated(props, {
		branchId,
		...prepared,
		shellEnv,
		credentials: [inheritedPassword],
		signal,
	});
};

/** Runs the checks with `vars` and with none of the project's variables that lead elsewhere. */
const runIsolated = async (
	props: VerifyProps,
	branch: {
		branchId: string;
		vars: Record<string, string>;
		shellEnv: NodeJS.ProcessEnv;
		envFiles: string[];
		credentials?: string[];
		computes?: string[];
		signal?: AbortSignal;
	},
): Promise<Check[]> => {
	const { branchId, vars, shellEnv, computes, signal } = branch;
	const [
		{
			staleBranchKeys,
			runProjectChecks,
			mayRunBun,
			readBunFiles,
			withoutEnvFiles,
		},
		{ isolatedVars },
		{ dotenvLoads, readTestEnvFiles },
		{ gitRepoRoot },
		{ untilAborted },
	] = await Promise.all([
		loadProjectChecks(),
		import("../verify/isolated_vars.js"),
		import("../verify/dotenv_files.js"),
		import("../utils/git.js"),
		import("../verify/rehearsal_branch.js"),
	]);
	const cwd = process.cwd();
	const reading = mayRunBun(cwd, props["--"])
		? readBunFiles(cwd, vars, props["--"])
		: undefined;
	const bun = await (reading && signal
		? untilAborted(signal, reading)
		: reading);
	const loads = [
		...dotenvLoads(gitRepoRoot(cwd) ?? cwd, branch.envFiles),
		...(bun ? [bun.raw] : []),
	];
	const project = {
		...readTestEnvFiles(cwd),
		...bun?.added,
		...process.env,
	};
	const isolated = isolatedVars(project, vars, {
		stale: staleBranchKeys(
			Object.assign({}, ...loads, project),
			vars,
			branchId,
		),
		loads,
		computes,
		credentials: [
			...(branch.credentials ?? []),
			props.apiKey,
			...[project, ...loads]
				.flatMap(({ NEON_API_KEY }) => NEON_API_KEY ?? [])
				.filter((key) => key.startsWith("napi_")),
		],
	});
	if (isolated.blocked.length > 0) {
		log.info(
			"Blocked for the tests, because they reach more than this branch: %s",
			isolated.blocked.join(", "),
		);
	}
	return runProjectChecks(
		cwd,
		{
			...bun?.added,
			...isolated.vars,
			...withoutEnvFiles(
				isolated.vars.BUN_OPTIONS ?? shellEnv.BUN_OPTIONS,
			),
		},
		props["--"],
		signal,
	);
};
