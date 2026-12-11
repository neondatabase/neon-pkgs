import type yargs from "yargs";
import { fillSingleProject } from "../utils/enrichers.js";
import * as loki from "./loki.js";

export const command = "logs";
export const describe =
	"Query branch logs with LogQL and discover stream labels";

export const builder = (argv: yargs.Argv) =>
	argv
		.usage("$0 logs <sub-command> [options]")
		.middleware(fillSingleProject as any)
		.command(
			"query <expression>",
			"Query logs using LogQL",
			loki.queryBuilder,
			(args) =>
				loki.handler({ ...args, query: args.expression } as never),
		)
		.command("labels", "List stream labels", loki.labelsBuilder, (args) =>
			loki.handler({ ...args, endpoint: "labels" } as never),
		)
		.command(
			"label-values <label>",
			"List values for a stream label",
			loki.labelValuesBuilder,
			(args) =>
				loki.handler({
					...args,
					endpoint: "label-values",
					name: args.label,
				} as never),
		)
		.command(loki.command, loki.describe, loki.builder, (args) =>
			loki.handler({ ...args, query: args.expression } as never),
		);

export const handler = (args: yargs.Argv) => args;
