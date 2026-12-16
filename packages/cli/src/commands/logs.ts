import type {
	ProjectBranchLogRecord,
	ProjectBranchLogSeverity,
	ProjectBranchLogSource,
	ProjectBranchLogsQueryRequest,
} from "@neon/sdk";
import type yargs from "yargs";
import { isNeonApiError } from "../api.js";
import { log } from "../log.js";
import type { BranchScopeProps } from "../types.js";
import { branchIdFromProps, fillSingleProject } from "../utils/enrichers.js";
import { noPassthrough, single } from "../utils/flags.js";
import { writer } from "../writer.js";
import * as loki from "./loki.js";

const REGION_NOTE =
	"Logs are currently available only for projects in aws-us-east-2, aws-us-east-1, aws-eu-central-1, and aws-ap-southeast-1.";
const LOGS_EPILOG = [
	REGION_NOTE,
	"Choose by result shape, not syntax: neon logs query accepts structured filters or LogQL and returns Neon records (table by default); neon logs loki also accepts LogQL and returns Loki's native envelope.",
	"For logs query, JSON/YAML expose is_truncated and may include next_cursor. If truncated without a cursor, the CLI errors without records; use --cursor only when next_cursor is returned.",
	"logs fields returns a fields array; Loki labels returns status/data. They expose the same low-cardinality names, not every log attribute. field-values returns values/is_truncated and accepts --source; Loki label-values returns status/data and accepts time bounds plus an optional selector.",
	"For more information, visit https://neon.com/docs/cli/logs",
].join("\n\n");

// `satisfies` fails the build if a value here leaves the SDK's union, so the CLI
// can never offer a source or severity the API rejects. Sources are keyed by the
// union, so the build also fails when the SDK gains one the CLI does not offer.
const LOG_SOURCES = Object.keys({
	function: true,
	storage: true,
	pg_endpoint: true,
	neon_auth: true,
	ai_gateway: true,
} satisfies Record<
	ProjectBranchLogSource,
	true
>) as readonly ProjectBranchLogSource[];

// CLI-only plurals / spellings agents try first. Values stay in the SDK union
// (and therefore in LOG_SOURCES) so the wire form never drifts.
const LOG_SOURCE_ALIASES = {
	functions: "function",
} as const satisfies Record<string, ProjectBranchLogSource>;

const LOG_SOURCE_CHOICES = [
	...LOG_SOURCES,
	...(Object.keys(LOG_SOURCE_ALIASES) as (keyof typeof LOG_SOURCE_ALIASES)[]),
] as const;

const parseLogSource = (raw: unknown): ProjectBranchLogSource | undefined => {
	const value = single("source")(raw);
	if (value === undefined) return undefined;
	if (Object.prototype.hasOwnProperty.call(LOG_SOURCE_ALIASES, value)) {
		return LOG_SOURCE_ALIASES[value as keyof typeof LOG_SOURCE_ALIASES];
	}
	return value as ProjectBranchLogSource;
};

const LOG_SORT_ORDERS = ["asc", "desc"] as const satisfies readonly NonNullable<
	ProjectBranchLogsQueryRequest["sort_order"]
>[];

const LOG_SEVERITIES = [
	"trace",
	"debug",
	"info",
	"warn",
	"error",
	"fatal",
] as const satisfies readonly ProjectBranchLogSeverity[];

const LOG_FIELDS = [
	"timestamp",
	"source",
	"service_name",
	"severity_text",
	"message",
] as const satisfies readonly (keyof ProjectBranchLogRecord)[];

export const escapeLogTableCell = (value: string): string =>
	value.replace(/\p{Cc}/gu, (character) =>
		character === "\n" || character === "\t"
			? character
			: `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
	);

export const escapeLogSingleLine = (value: string): string =>
	value.replace(
		/\p{Cc}/gu,
		(character) =>
			`\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
	);

const PORTABLE_LOG_CURSOR = /^[A-Za-z0-9._~+/=-]+$/u;

export const assertReachableLogsPage = ({
	is_truncated,
	next_cursor,
}: {
	is_truncated: boolean;
	next_cursor?: string;
}): void => {
	if (is_truncated && !next_cursor) {
		throw new Error(
			"Neon returned an incomplete logs page without a pagination cursor. No records were printed because the result cannot be completed; retry the command.",
		);
	}
	if (
		is_truncated &&
		next_cursor !== undefined &&
		!PORTABLE_LOG_CURSOR.test(next_cursor)
	) {
		throw new Error(
			"Neon returned a pagination cursor containing characters that are unsafe in supported shells. No records were printed because the next page cannot be requested safely.",
		);
	}
};

const logLimit = (value: unknown): number | undefined => {
	if (value === undefined) return undefined;
	if (
		Array.isArray(value) ||
		typeof value !== "number" ||
		!Number.isInteger(value) ||
		value < 1 ||
		value > 1000
	) {
		throw new Error("--limit must be an integer from 1 to 1000.");
	}
	return value;
};

// The structured content filters. `--logql` replaces all of them, so supplying
// both is rejected before the request. The window, limit, sort order and cursor
// bound the query rather than form part of the selection, so they combine with
// `--logql` freely.
const CONTENT_FILTERS = [
	"source",
	"service-name",
	"scope-name",
	"minimum-severity",
	"severity-text",
	"body-contains",
	"trace-id",
] as const;

const scopeOptions = {
	"project-id": {
		describe: "Project ID (default: .neon, else NEON_PROJECT_ID)",
		type: "string",
		coerce: single("project-id"),
	},
	branch: {
		describe: "Branch ID or name",
		type: "string",
		coerce: single("branch"),
	},
} as const;

const windowOptions = (defaultWindow: "1h" | "6h") =>
	({
		since: {
			describe: `Length of the window, ending at --end-time or now. Defaults to ${defaultWindow}; the maximum window is 7d. Mutually exclusive with --start-time.`,
			type: "string",
			coerce: single("since"),
		},
		"start-time": {
			describe:
				"Inclusive start of the window (RFC 3339, e.g. 2025-01-01T00:00:00Z). The maximum window is 7d. Mutually exclusive with --since.",
			type: "string",
			coerce: single("start-time"),
		},
		"end-time": {
			describe:
				"Exclusive end of the window (RFC 3339). Defaults to the current time.",
			type: "string",
			coerce: single("end-time"),
		},
	}) as const;

export const command = "logs";
export const describe =
	"Query branch logs as records or use the Loki API for labels and native responses";

export const builder = (argv: yargs.Argv) =>
	argv
		.usage("$0 logs <sub-command> [options]")
		.options(scopeOptions)
		.middleware(fillSingleProject as any)
		.command(
			"query",
			"Return Neon log records using structured filters or LogQL",
			(yargs) =>
				yargs
					.epilogue(LOGS_EPILOG)
					.options({
						...windowOptions("1h"),
						limit: {
							describe:
								"Requested records per page (1-1000); a timestamp group can raise the response to 2,000",
							type: "number",
							default: 100,
							coerce: logLimit,
						},
						cursor: {
							describe:
								"Pagination cursor returned as next_cursor by a previous call. Repeat the same time range and filters.",
							type: "string",
							coerce: single("cursor"),
						},
						"sort-order": {
							describe:
								"Order records by timestamp. Defaults to desc (newest first).",
							type: "string",
							choices: LOG_SORT_ORDERS,
							coerce: single("sort-order"),
						},
						source: {
							describe: "Only records emitted by this service",
							type: "string",
							choices: LOG_SOURCE_CHOICES,
							coerce: parseLogSource,
						},
						"service-name": {
							describe:
								"Match the OpenTelemetry service.name resource attribute exactly",
							type: "string",
							coerce: single("service-name"),
						},
						"scope-name": {
							describe:
								"Match the OpenTelemetry instrumentation scope name exactly",
							type: "string",
							coerce: single("scope-name"),
						},
						"minimum-severity": {
							describe:
								"Compatibility option rejected by the current API. Use --severity-text; discover values with `neon logs field-values severity_text`.",
							type: "string",
							choices: LOG_SEVERITIES,
							coerce: single("minimum-severity"),
						},
						"severity-text": {
							describe:
								"Match the OpenTelemetry severity text exactly. Run `neon logs field-values severity_text` to discover the values present.",
							type: "string",
							coerce: single("severity-text"),
						},
						"body-contains": {
							describe:
								"Match the case-sensitive rendered message. Structured bodies are rendered as compact JSON.",
							type: "string",
							alias: "search",
							coerce: single("body-contains"),
						},
						"trace-id": {
							describe:
								"Match records carrying this trace ID (32 lowercase hex digits)",
							type: "string",
							coerce: single("trace-id"),
						},
						logql: {
							describe:
								"Raw LogQL expression (stream selectors, line filters and string metadata filters); returns Neon log records, not the Loki envelope. Replaces structured filters; the window, --limit, --sort-order and --cursor still apply.",
							type: "string",
							coerce: single("logql"),
						},
					})
					.conflicts("since", "start-time")
					.conflicts("logql", [...CONTENT_FILTERS])
					.example([
						[
							"$0 logs query --since 30m",
							"The last 30 minutes of logs on the default branch",
						],
						[
							'$0 logs query --branch main --source pg_endpoint --body-contains "connection refused"',
							"Postgres compute messages containing this text on main",
						],
						[
							'$0 logs query --since 1h --logql \'{entity_type="function"} |= "timeout"\'',
							"Run LogQL and keep the Neon log-record response",
						],
					])
					.strict()
					.check(noPassthrough("logs query")),
			(args) => query(args as any),
		)
		.command(
			"fields",
			"List discoverable low-cardinality log field names",
			(yargs) =>
				yargs
					.epilogue(LOGS_EPILOG)
					.strict()
					.check(noPassthrough("logs fields")),
			(args) => fields(args as any),
		)
		.command(
			"field-values <field>",
			"List observed values for a discoverable log field",
			(yargs) =>
				yargs
					.epilogue(LOGS_EPILOG)
					.positional("field", {
						describe:
							"Field name returned by `neon logs fields` for this branch; not every record attribute is available for discovery.",
						type: "string",
						demandOption: true,
					})
					.options({
						...windowOptions("6h"),
						source: {
							describe:
								"Only consider records emitted by this service",
							type: "string",
							choices: LOG_SOURCE_CHOICES,
							coerce: parseLogSource,
						},
						limit: {
							describe:
								"Maximum distinct values to return (1-1000); the response may be truncated",
							type: "number",
							coerce: logLimit,
						},
					})
					.conflicts("since", "start-time")
					.example([
						[
							"$0 logs field-values service_name --since 6h",
							"Service names seen in the last six hours",
						],
					])
					.strict()
					.check(noPassthrough("logs field-values")),
			(args) => fieldValues(args as any),
		)
		.command(loki.command, loki.describe, loki.builder, (args) =>
			loki.handler(args as never),
		)
		.epilogue(LOGS_EPILOG);

export const handler = (args: yargs.Argv) => {
	return args;
};

export type LogsQueryFlags = {
	since?: string;
	startTime?: string;
	endTime?: string;
	limit?: number;
	cursor?: string;
	sortOrder?: (typeof LOG_SORT_ORDERS)[number];
	source?: ProjectBranchLogSource;
	serviceName?: string;
	scopeName?: string;
	minimumSeverity?: ProjectBranchLogSeverity;
	severityText?: string;
	bodyContains?: string;
	traceId?: string;
	logql?: string;
};

/**
 * Map the parsed flags onto the request body, dropping everything the user did
 * not supply so the API applies its own defaults rather than ours.
 */
export const buildLogsQueryBody = (
	flags: LogsQueryFlags,
): ProjectBranchLogsQueryRequest => {
	const body: ProjectBranchLogsQueryRequest = {};
	if (flags.since !== undefined) body.since = flags.since;
	if (flags.startTime !== undefined) body.start_time = flags.startTime;
	if (flags.endTime !== undefined) body.end_time = flags.endTime;
	if (flags.limit !== undefined) body.limit = flags.limit;
	if (flags.cursor !== undefined) body.cursor = flags.cursor;
	if (flags.sortOrder !== undefined) body.sort_order = flags.sortOrder;
	if (flags.source !== undefined) body.source = flags.source;
	if (flags.serviceName !== undefined) body.service_name = flags.serviceName;
	if (flags.scopeName !== undefined) body.scope_name = flags.scopeName;
	if (flags.minimumSeverity !== undefined) {
		body.minimum_severity = flags.minimumSeverity;
	}
	if (flags.severityText !== undefined) {
		body.severity_text = flags.severityText;
	}
	if (flags.bodyContains !== undefined) {
		body.body_contains = flags.bodyContains;
	}
	if (flags.traceId !== undefined) body.trace_id = flags.traceId;
	if (flags.logql !== undefined) body.logql = flags.logql;
	return body;
};

const describeWindow = (
	window: { since?: string; startTime?: string; endTime?: string },
	defaultSince: "1h" | "6h",
): string =>
	window.startTime
		? `window from ${window.startTime} to ${window.endTime ?? "now"}`
		: `${window.since ?? defaultSince} window ending ${window.endTime ?? "now"}`;

const apiErrorReason = (data: unknown): string | undefined => {
	if (typeof data !== "object" || data === null || !("reason" in data)) {
		return undefined;
	}
	return typeof data.reason === "string" ? data.reason : undefined;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const isOptionalString = (value: unknown): value is string | undefined =>
	value === undefined || typeof value === "string";

// `source` is any string so that a source the API adds before the next CLI
// release still prints.
type LogRecord = Omit<ProjectBranchLogRecord, "source"> & { source?: string };

const isLogRecord = (value: unknown): value is LogRecord =>
	isRecord(value) &&
	typeof value.timestamp === "string" &&
	!Number.isNaN(Date.parse(value.timestamp)) &&
	typeof value.message === "string" &&
	isOptionalString(value.source) &&
	isOptionalString(value.entity_id) &&
	isOptionalString(value.service_name) &&
	isOptionalString(value.scope_name) &&
	isOptionalString(value.severity_text) &&
	(value.severity_number === undefined ||
		(typeof value.severity_number === "number" &&
			Number.isInteger(value.severity_number) &&
			value.severity_number >= 0 &&
			value.severity_number <= 24)) &&
	isOptionalString(value.trace_id) &&
	isOptionalString(value.span_id) &&
	isRecord(value.attributes);

function assertLogsQueryResponse(value: unknown): asserts value is {
	logs: LogRecord[];
	next_cursor?: string;
	is_truncated: boolean;
} {
	if (
		!isRecord(value) ||
		!Array.isArray(value.logs) ||
		!value.logs.every(isLogRecord) ||
		!isOptionalString(value.next_cursor) ||
		typeof value.is_truncated !== "boolean"
	) {
		throw new Error(
			"Neon returned an invalid logs query response; expected logs[] and is_truncated.",
		);
	}
}

function assertLogFieldsResponse(
	value: unknown,
): asserts value is { fields: string[] } {
	if (
		!isRecord(value) ||
		!Array.isArray(value.fields) ||
		!value.fields.every((field) => typeof field === "string")
	) {
		throw new Error(
			"Neon returned an invalid log fields response; expected fields[].",
		);
	}
}

function assertLogFieldValuesResponse(
	value: unknown,
): asserts value is { values: string[]; is_truncated: boolean } {
	if (
		!isRecord(value) ||
		!Array.isArray(value.values) ||
		!value.values.every((field) => typeof field === "string") ||
		typeof value.is_truncated !== "boolean"
	) {
		throw new Error(
			"Neon returned an invalid log field-values response; expected values[] and is_truncated.",
		);
	}
}

const query = async (
	props: BranchScopeProps & LogsQueryFlags,
): Promise<void> => {
	const branchId = await branchIdFromProps(props);
	const { data } = await props.apiClient.queryProjectBranchLogs(
		props.projectId,
		branchId,
		buildLogsQueryBody(props),
	);

	assertLogsQueryResponse(data);
	assertReachableLogsPage(data);

	if (props.output === "json" || props.output === "yaml") {
		writer(props).end(data, {
			fields: ["logs", "next_cursor", "is_truncated"],
		});
		return;
	}

	writer(props).end(
		data.logs.map((record) => ({
			timestamp: escapeLogTableCell(record.timestamp),
			source:
				record.source === undefined
					? undefined
					: escapeLogTableCell(record.source),
			service_name:
				record.service_name === undefined
					? undefined
					: escapeLogTableCell(record.service_name),
			severity_text:
				record.severity_text === undefined
					? undefined
					: escapeLogTableCell(record.severity_text),
			message: escapeLogTableCell(record.message),
		})),
		{
			fields: LOG_FIELDS,
			title: "logs",
			emptyMessage: `No logs found in the ${describeWindow(props, "1h")}.`,
		},
	);

	// Guidance goes to stderr, and only in table mode: stdout carries the
	// machine-readable envelope and must stay parseable.
	if (data.is_truncated && data.next_cursor) {
		log.info(
			`More logs matched than were returned. Re-run with the same filters plus --cursor=${data.next_cursor} to fetch the next page.`,
		);
	}
};

const fields = async (props: BranchScopeProps): Promise<void> => {
	const branchId = await branchIdFromProps(props);
	const { data } = await props.apiClient.listProjectBranchLogFields(
		props.projectId,
		branchId,
	);

	assertLogFieldsResponse(data);

	if (props.output === "json" || props.output === "yaml") {
		writer(props).end(data, { fields: ["fields"] });
		return;
	}

	writer(props).end(
		data.fields.map((field) => ({ field: escapeLogTableCell(field) })),
		{
			fields: ["field"],
			title: "fields",
			emptyMessage: "No log fields found.",
		},
	);
};

const fieldValues = async (
	props: BranchScopeProps & {
		field: string;
		since?: string;
		startTime?: string;
		endTime?: string;
		source?: ProjectBranchLogSource;
		limit?: number;
	},
): Promise<void> => {
	const branchId = await branchIdFromProps(props);
	let data;
	try {
		({ data } = await props.apiClient.listProjectBranchLogFieldValues({
			projectId: props.projectId,
			branchId,
			fieldName: props.field,
			...(props.since !== undefined ? { since: props.since } : {}),
			...(props.startTime !== undefined
				? { start_time: props.startTime }
				: {}),
			...(props.endTime !== undefined ? { end_time: props.endTime } : {}),
			...(props.source !== undefined ? { source: props.source } : {}),
			...(props.limit !== undefined ? { limit: props.limit } : {}),
		}));
	} catch (error) {
		if (
			isNeonApiError(error) &&
			error.status === 400 &&
			apiErrorReason(error.data) === "unknown_field"
		) {
			throw new Error(
				`Unknown log field "${escapeLogSingleLine(props.field)}". Run \`neon logs fields --project-id ${escapeLogSingleLine(props.projectId)} --branch ${escapeLogSingleLine(branchId)}\` to list the fields this branch supports.`,
			);
		}
		throw error;
	}

	assertLogFieldValuesResponse(data);

	if (props.output === "json" || props.output === "yaml") {
		writer(props).end(data, { fields: ["values", "is_truncated"] });
		return;
	}

	writer(props).end(
		data.values.map((value) => ({ value: escapeLogTableCell(value) })),
		{
			fields: ["value"],
			title: "values",
			emptyMessage: `No values found in the ${describeWindow(props, "6h")}.`,
		},
	);

	if (data.is_truncated) {
		log.info(
			`More values exist than were returned for "${escapeLogSingleLine(props.field)}". Narrow the window with --since or --start-time, restrict --source, or raise --limit, then run it again.`,
		);
	}
};
