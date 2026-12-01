import type yargs from "yargs";

import { fillSingleProject } from "../utils/enrichers.js";
import {
	applyCmd,
	applyFlags,
	type ConfigProps,
	envFlag,
	envPullFlag,
} from "./config.js";
import { DEPLOY_COMMANDS_EPILOGUE } from "./deploy_help.js";

export const command = "deploy";
export const describe =
	"Apply a neon.ts policy to a branch (alias for `config apply`)";
export const builder = (argv: yargs.Argv) =>
	argv
		.usage("$0 deploy [options]")
		.options({
			"project-id": {
				describe: "Project ID (default: NEON_PROJECT_ID, else .neon)",
				type: "string",
			},
			branch: {
				describe: "Branch ID or name",
				type: "string",
			},
			config: {
				describe:
					"Path to a neon.ts policy (defaults to the neon.ts next to .neon, or in cwd without one)",
				type: "string",
			},
			...envFlag,
			...applyFlags,
			...envPullFlag,
		})
		.middleware(fillSingleProject as any)
		.epilogue(DEPLOY_COMMANDS_EPILOGUE)
		.strict();

export const handler = (props: ConfigProps) => applyCmd(props);
