import type yargs from "yargs";
import { log } from "../log.js";
import type { CommonProps } from "../types.js";
import { announceTargetBranch } from "../utils/branch_notice.js";
import { getCliName } from "../utils/cli_name.js";
import {
	fillSingleProject,
	type ResolvedBranchRef,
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
	temporaryBranch: boolean;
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
	"Run the project's type check and tests, or rehearse its pending migrations";

const DURATION = /^(\d+)(ms|s)$/;

export const builder = (argv: yargs.Argv) =>
	argv
		.usage("$0 verify [options] [-- command]")
		.options({
			migration: {
				describe:
					"Apply the pending migrations to a temporary child of the linked branch and report how long each one blocks writes and what it breaks for the version that is deployed. Skips the type check and tests",
				type: "boolean",
				default: false,
			},
			"temporary-branch": {
				describe:
					"Run everything on a temporary child of the linked branch: apply and check the pending migrations as --migration does, then run the type check and tests, or the command after --, with only the credentials of that branch",
				type: "boolean",
				default: false,
			},
			migrations: {
				describe:
					"Directory of migrations, for a project without drizzle.config.ts. Implies --migration unless --temporary-branch is set. Without a Drizzle journal, every .sql file in it counts as pending, in name order, so name a directory that holds only the unapplied ones",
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
		.example("$0 verify", "Run the type check and tests")
		.example("$0 verify --migration", "Rehearse the pending migrations")
		.example(
			"$0 verify --temporary-branch",
			"Check the migrations, types and tests before a deploy",
		)
		.example(
			"$0 verify --temporary-branch -- npm run check",
			"Check the migrations, then run a script of the project instead of the type check and tests",
		)
		.epilogue(
			helpEpilogue(
				"Exits 0 when every check passed, 1 when one failed or the command could not run, and 2 when none failed and at least one was inconclusive.",
			),
		)
		.check((args) => {
			if (args.migrations === "") {
				throw new Error("--migrations needs a directory.");
			}
			if (args.migration && args["temporary-branch"]) {
				throw new Error(
					"--temporary-branch checks the migrations too, and --migration skips the tests. Pass one of them.",
				);
			}
			if (
				args["accept-breaking"] &&
				!args.migration &&
				!args["temporary-branch"] &&
				args.migrations === undefined
			) {
				throw new Error(
					"--accept-breaking needs --migration or --temporary-branch.",
				);
			}
			if (
				args["--"] !== undefined &&
				!args["temporary-branch"] &&
				(args.migration || args.migrations !== undefined)
			) {
				throw new Error(
					"--migration runs no command. Pass --temporary-branch to run one on the migrated branch.",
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
	if (props.temporaryBranch || !rehearses(props)) {
		const { assertBunVersion, mayRunBun } = await loadProjectChecks();
		const cwd = process.cwd();
		if (mayRunBun(cwd, props["--"])) {
			await assertBunVersion(cwd, props["--"]);
		}
	}
	const branch = await resolveBranchRef(props);
	const checks = rehearses(props)
		? await rehearse(props, branch)
		: await checkProject(props, branch);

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

const rehearses = ({
	migration,
	temporaryBranch,
	migrations,
}: VerifyProps): boolean =>
	migration || temporaryBranch || migrations !== undefined;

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
			props.temporaryBranch
				? (migrated, signal) =>
						checkOnTemporaryBranch(props, migrated, signal)
				: undefined,
		);
	} catch (error) {
		if (!(error instanceof Interrupted)) throw error;
		log.error(error.message);
		process.exit(error.exitCode);
	}
};

const checkProject = async (
	props: VerifyProps,
	branch: ResolvedBranchRef,
): Promise<Check[]> => {
	let { branchName, isProtected } = branch;
	if (isProtected === undefined) {
		// The listing lacked a branch that was passed by ID.
		const { data } = await props.apiClient.getProjectBranch(
			props.projectId,
			branch.branchId,
		);
		branchName = data.branch.name;
		isProtected = data.branch.protected;
	}
	if (isProtected) {
		throw new Error(
			`Branch ${branchName} (${branch.branchId}) is protected, so ${getCliName()} verify does not run the project's tests against it. Switch to a development branch with \`${getCliName()} checkout <name>\`, or pass --branch <name>.`,
		);
	}
	const {
		captureShellEnv,
		devEnvContext,
		loadDevEnvFiles,
		reportDevCredential,
		staleBranchKeys,
		resolveNeonEnvVars,
		runProjectChecks,
		mayRunBun,
		readBunFiles,
		withoutEnvFiles,
	} = await loadProjectChecks();
	const cwd = process.cwd();
	const shellEnv = captureShellEnv();
	loadDevEnvFiles(props, cwd);
	const { vars, credential } = await resolveNeonEnvVars({
		...devEnvContext(props, branch.branchId, cwd, shellEnv),
		// A deploy may follow this command, so neon.ts can be ahead of the branch.
		skipUndeployed: true,
	});
	reportDevCredential(credential);
	// A dotenv file pulled for another branch must not send the tests to that branch.
	for (const key of staleBranchKeys(process.env, vars, branch.branchId)) {
		delete process.env[key];
	}
	const bun = mayRunBun(cwd, props["--"])
		? await readBunFiles(cwd, vars, props["--"])
		: undefined;
	const added = { ...bun?.added };
	for (const key of staleBranchKeys(added, vars, branch.branchId)) {
		delete added[key];
	}
	announceTargetBranch(props, branch, "Running checks against");
	return runProjectChecks(
		cwd,
		{
			...added,
			...vars,
			...(bun && withoutEnvFiles(shellEnv.BUN_OPTIONS)),
		},
		props["--"],
	);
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

const checkOnTemporaryBranch = async (
	props: VerifyProps,
	branch: MigratedBranch,
	signal: AbortSignal,
): Promise<Check[]> => {
	const [
		{
			captureShellEnv,
			devEnvContext,
			loadDevEnvFiles,
			staleBranchKeys,
			resolveNeonEnvVars,
			runProjectChecks,
			mayRunBun,
			readBunFiles,
			withoutEnvFiles,
		},
		{ isolatedVars, readTestEnvFiles, withConnection },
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
		const { vars } = await resolveNeonEnvVars({
			...devEnvContext(props, branchId, cwd, shellEnv),
			...(props.roleName ? { roleName: props.roleName } : {}),
			...(databaseName && mustChoose ? { databaseName } : {}),
			// Nothing of the linked branch is reused, or revoked because this branch replaces it.
			env: {},
			skipUndeployed: true,
		});
		if (vars.NEON_AUTH_BASE_URL !== undefined) {
			// Tests sign in from localhost, which the settings copied from the linked branch can refuse.
			await getNeonClient(props)
				.auth.allowLocalhost.update({
					projectId: props.projectId,
					branchId,
					allow_localhost: true,
				})
				.catch((error: unknown) => {
					throw fromSdkError(error, props.apiHost);
				});
		}
		return withConnection(vars, connection);
	};
	const vars = await untilAborted(signal, prepare());
	const bun = mayRunBun(cwd, props["--"])
		? await untilAborted(signal, readBunFiles(cwd, vars, props["--"]))
		: undefined;
	const testFiles = readTestEnvFiles(cwd);
	const project = { ...testFiles, ...bun?.added, ...process.env };
	const isolated = isolatedVars(project, vars, {
		stale: staleBranchKeys(project, vars, branchId),
		files: [testFiles, bun?.raw ?? {}],
		credentials: [
			inheritedPassword,
			props.apiKey,
			project.NEON_API_KEY ?? "",
			bun?.raw.NEON_API_KEY ?? "",
		],
	});
	if (isolated.emptied.length > 0) {
		log.info(
			"Left empty for the tests, because they reach more than this branch: %s",
			isolated.emptied.join(", "),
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
