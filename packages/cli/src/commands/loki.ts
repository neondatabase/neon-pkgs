import type yargs from "yargs";
import { DEFAULT_API_HOST, NeonApiError } from "../api.js";
import type { BranchScopeProps } from "../types.js";
import { branchIdFromProps } from "../utils/enrichers.js";
import { noPassthrough, single } from "../utils/flags.js";
import { writer } from "../writer.js";

type LokiProps = BranchScopeProps & {
	query?: string;
	name?: string;
	endpoint?: string;
	since?: string;
	start?: string;
	end?: string;
	limit?: number;
	step?: string;
	direction?: "forward" | "backward";
};

const LABEL_VALUES = /^label\/([a-zA-Z_][a-zA-Z0-9_]*)\/values$/;
const endpoint = (value: unknown): string => {
	const path = single("endpoint")(value);
	if (
		!path ||
		(path !== "query_range" &&
			path !== "labels" &&
			!LABEL_VALUES.test(path))
	) {
		throw new Error(
			"--endpoint must be query_range, labels, or label/<name>/values.",
		);
	}
	return path;
};

const validate = (props: LokiProps) => {
	if ((props.endpoint ?? "query_range") === "query_range") {
		if (!props.query?.trim())
			throw new Error(
				"Pass a LogQL query, e.g. neon logs query '{entity_type=\"function\"}'.",
			);
		return;
	}
	for (const name of ["limit", "direction", "step"] as const) {
		if (props[name] !== undefined)
			throw new Error(
				`--${name} applies only to --endpoint query_range.`,
			);
	}
};
const limit = (value: unknown): number | undefined => {
	if (value === undefined) return undefined;
	if (
		typeof value !== "number" ||
		!Number.isSafeInteger(value) ||
		value < 1
	) {
		throw new Error("--limit must be a positive integer.");
	}
	return value;
};

const windowOptions = {
	"project-id": {
		describe: "Project ID (default: .neon, else NEON_PROJECT_ID)",
		type: "string",
		coerce: single("project-id"),
	},
	branch: {
		describe:
			"Branch ID or name (defaults to the project's default branch)",
		type: "string",
		coerce: single("branch"),
	},
	since: {
		describe:
			"Lookback as a Go duration, e.g. 30m or 24h; --start takes precedence.",
		type: "string",
		coerce: single("since"),
	},
	start: {
		describe: "Window start as RFC 3339 or Unix nanoseconds",
		type: "string",
		coerce: single("start"),
	},
	end: {
		describe: "Window end as RFC 3339 or Unix nanoseconds",
		type: "string",
		coerce: single("end"),
	},
} as const;
const rangeOptions = {
	step: {
		describe:
			"Log-volume evaluation step in seconds or as a duration (at least 1ms)",
		type: "string",
		coerce: single("step"),
	},
	limit: {
		describe: "Maximum log lines; the server enforces its own cap",
		type: "number",
		coerce: limit,
	},
	direction: {
		describe: "Timestamp order",
		type: "string",
		choices: ["forward", "backward"],
		coerce: single("direction"),
	},
} as const;

const output = (argv: yargs.Argv, commandName: string) =>
	argv
		.default("output", "json")
		.middleware((args) => {
			noPassthrough(`logs ${commandName}`)(args);
			if (args.output !== "json" && args.output !== "yaml") {
				throw new Error(
					`--output must be json or yaml for neon logs ${commandName}.`,
				);
			}
		}, true)
		.strict();

const queryDescription =
	"LogQL stream query or supported log-volume expression";
const epilogue =
	"Stream queries support selectors, line filters and string metadata filters; parser/format stages and general metric queries are unsupported. Use --output json (default) or yaml. The native envelope preserves warnings. Stream results have no cursor and may be incomplete at the limit even without a warning. Timestamps are Unix-nanosecond strings with microsecond storage precision; matrix timestamps are Unix seconds. Label discovery can return 404 when an AI Gateway query succeeds.";

export const queryBuilder = (argv: yargs.Argv) =>
	output(
		argv
			.usage("$0 logs query <expression> [options]")
			.positional("expression", {
				describe: queryDescription,
				type: "string",
				coerce: single("expression"),
			})
			.options({ ...windowOptions, ...rangeOptions })
			.example(
				'$0 logs query \'{entity_type="function"} |= "timeout"\' --since 30m',
				"Query function logs",
			)
			.epilogue(epilogue),
		"query",
	);

export const labelsBuilder = (argv: yargs.Argv) =>
	output(
		argv
			.options({
				...windowOptions,
				query: {
					describe: "Optional stream selector",
					type: "string",
					coerce: single("query"),
				},
			})
			.epilogue(epilogue),
		"labels",
	);

export const labelValuesBuilder = (argv: yargs.Argv) =>
	output(
		argv
			.positional("label", {
				describe: "Stream label name",
				type: "string",
				coerce: single("label"),
			})
			.options({
				...windowOptions,
				query: {
					describe: "Optional stream selector",
					type: "string",
					coerce: single("query"),
				},
			})
			.epilogue(epilogue),
		"label-values",
	);

export const command = "loki [expression]";
export const describe =
	"Deprecated alias for logs query (also accepts legacy label endpoints)";
export const builder = (argv: yargs.Argv) =>
	output(
		argv
			.usage("$0 logs loki [expression] [options]")
			.positional("expression", {
				describe: queryDescription,
				type: "string",
				coerce: single("expression"),
			})
			.options({
				...windowOptions,
				...rangeOptions,
				endpoint: {
					describe:
						"Legacy endpoint: query_range, labels, or label/<name>/values",
					type: "string",
					default: "query_range",
					coerce: endpoint,
				},
			})
			.middleware(
				(args) =>
					validate({
						...args,
						query: args.expression,
					} as unknown as LokiProps),
				true,
			)
			.epilogue(epilogue),
		"loki",
	);

export const handler = async (props: LokiProps) => {
	const endpoint = props.endpoint ?? "query_range";
	const label =
		endpoint === "label-values"
			? props.name
			: LABEL_VALUES.exec(endpoint)?.[1];
	if (
		endpoint !== "query_range" &&
		endpoint !== "labels" &&
		label === undefined
	) {
		throw new Error(
			"Unknown Loki endpoint. Use neon logs labels or neon logs label-values.",
		);
	}
	if (endpoint === "query_range" && !props.query?.trim()) {
		throw new Error(
			"Pass a LogQL query, e.g. neon logs query '{entity_type=\"function\"}'.",
		);
	}
	if (
		endpoint !== "query_range" &&
		(props.limit !== undefined ||
			props.direction !== undefined ||
			props.step !== undefined)
	) {
		throw new Error(
			"--limit, --direction and --step apply only to log queries.",
		);
	}
	const branchId = await branchIdFromProps(props);
	const { fromSdkError, getNeonClient } = await import("../neon_client.js");
	const { loki } = getNeonClient(props).logs;
	const scope = {
		projectId: props.projectId,
		branchId,
		since: props.since,
		start: props.start,
		end: props.end,
	};
	const request =
		endpoint === "query_range"
			? loki.queryRange({
					...scope,
					query: props.query as string,
					includeMetadata: true,
					limit: props.limit,
					step: props.step,
					direction: props.direction,
				})
			: label === undefined
				? loki.labels({ ...scope, query: props.query })
				: loki.labelValues({
						...scope,
						name: label,
						query: props.query,
					});
	const data = await request.catch((error: unknown) => {
		const failure = fromSdkError(
			error,
			new URL(
				"/telemetry/v1",
				props.apiHost ?? DEFAULT_API_HOST,
			).toString(),
		);
		if (
			!(failure instanceof NeonApiError) ||
			failure.status === undefined ||
			failure.status < 400
		)
			throw failure;
		throw new NeonApiError(
			`Loki request failed with status ${failure.status}`,
			{
				status: failure.status,
				statusText: failure.statusText,
				data: failure.data,
				headers: failure.headers,
				requestPath: failure.requestPath,
			},
		);
	});
	writer({ output: props.output }).end(data, { fields: [] });
};
