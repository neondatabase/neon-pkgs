import {
	listProjectBranchLogFields,
	listProjectBranchLogFieldValues,
	queryProjectBranchLogs,
} from "../../client/sdk.gen.js";
import type {
	ListProjectBranchLogFieldValuesData,
	ProjectBranchLogFieldValuesResponse,
	ProjectBranchLogRecord,
	ProjectBranchLogsQueryRequest,
	ProjectBranchLogsQueryResponse,
} from "../../client/types.gen.js";
import type { CallOptions, RequestContext } from "../context.js";
import { NeonClientError } from "../errors.js";
import { type Paginated, paginate } from "../paginate.js";
import {
	invalidParamsResult,
	validateCallOptions,
	validateParams,
} from "../params.js";
import type { NeonResult, Outcome } from "../result.js";
import { Loki } from "./loki.js";

/**
 * Structured filters or supported raw `logql` input for {@link Logs.query}. Raw
 * LogQL allows one stream selector with line or string-metadata filters; parser
 * stages such as `| json` and aggregations are not supported.
 *
 * `cursor` is absent because {@link Paginated} owns paging: the endpoint requires
 * every filter and the time window to be repeated unchanged on each page, and
 * threading the cursor here is what guarantees that.
 */
export type LogQueryInput = Omit<ProjectBranchLogsQueryRequest, "cursor">;

/** Query parameters for {@link Logs.fieldValues}. */
export type LogFieldValuesQuery = NonNullable<
	ListProjectBranchLogFieldValuesData["query"]
>;

export type LogsQueryParams = {
	projectId: string;
	branchId: string;
} & LogQueryInput;
export type LogsFieldsParams = { projectId: string; branchId: string };
export type LogsFieldValuesParams = {
	projectId: string;
	branchId: string;
	fieldName: string;
} & LogFieldValuesQuery;

/**
 * Branch-scoped logs emitted by the services running on a branch — Neon Functions,
 * object storage, Postgres computes, Neon Auth, and the AI Gateway. Grouped under
 * `neon.logs.*` alongside the other branch-scoped product surfaces.
 *
 * Private Beta. Telemetry is region-gated, so a branch outside an enabled region answers
 * `404` with `reason: "telemetry_not_enabled"` rather than an empty result — treat that
 * as an ordinary outcome. `source: "neon_auth"` and `source: "ai_gateway"` answer the
 * same `404` while the project's logs for that service are not enabled, even when the
 * other sources return logs. A branch that has telemetry but nothing recorded answers
 * `200` with an empty array, and one whose backend is down answers `503`, which the
 * client retries on by default. Exhausted log read capacity answers `429` with a
 * `Retry-After`, retried by default only when that delay is at most 10 seconds and
 * fits the request deadline.
 *
 * The API currently rejects `minimum_severity`; use `severity_text` to match the
 * exact severity text.
 */
export class Logs<DThrow extends boolean> {
	/**
	 * Loki-native query and label responses. `query` returns normalized API v2 records
	 * from structured filters or raw LogQL; `fields`/`fieldValues` use API v2 discovery.
	 */
	readonly loki: Loki<DThrow>;
	readonly #ctx: RequestContext;

	constructor(ctx: RequestContext) {
		this.#ctx = ctx;
		this.loki = new Loki<DThrow>(ctx);
	}

	/**
	 * Query branch logs as normalized `ProjectBranchLogRecord` items using structured
	 * filters or supported raw `logql` (one stream selector with line or
	 * string-metadata filters).
	 * The SDK follows `next_cursor` only when the page is marked `is_truncated`; a
	 * truncated page without a cursor raises an error instead of returning partial data.
	 * Use `loki.queryRange` for Loki's native response. Supported filters combine
	 * with `AND`.
	 *
	 * Give the window as either `since` or `start_time` — supplying both is rejected.
	 * `logql` replaces the seven content filters rather than adding to them, while
	 * `limit`, `sort_order`, and the time window still apply alongside it. With no
	 * window the query covers the last hour, and seven days is the widest range served.
	 *
	 * @apiCall POST /projects/{project_id}/branches/{branch_id}/logs/query (cursor-paginated)
	 */
	query(params: LogsQueryParams): Paginated<ProjectBranchLogRecord, DThrow>;
	query<Throw extends boolean = DThrow>(
		params: LogsQueryParams,
		opts: CallOptions<Throw>,
	): Paginated<ProjectBranchLogRecord, Throw>;
	query(
		params: LogsQueryParams,
		opts?: CallOptions,
	): Paginated<ProjectBranchLogRecord, boolean> {
		const invalid =
			validateParams(params, "logs.query", {
				projectId: "string",
				branchId: "string",
			}) ?? validateCallOptions(opts);
		const { projectId, branchId, ...input } = invalid
			? ({} as LogsQueryParams)
			: params;
		// Snapshot the filters. The endpoint returns wrong results unless every page
		// repeats them unchanged, and a `Paginated` is lazy — reading `input` per page
		// would let a caller mutating it afterwards change the query mid-walk.
		const filters = { ...input };
		return paginate<ProjectBranchLogRecord, ProjectBranchLogsQueryResponse>(
			async (cursor, signal) => {
				if (invalid) throw invalid;
				const page = await queryProjectBranchLogs({
					client: this.#ctx.client,
					path: { project_id: projectId, branch_id: branchId },
					body: { ...filters, cursor },
					throwOnError: false,
					signal,
				});
				// Truncated with nothing to resume from: the remaining records are
				// unreachable. Stopping here would hand back a partial page that looks
				// like the whole result.
				if (page.data?.is_truncated && !page.data.next_cursor) {
					return {
						response: page.response,
						error: new NeonClientError(
							"Neon reported more log records than it returned but gave no cursor to reach them.",
						),
					};
				}
				return page;
			},
			(data) => ({
				items: data?.logs ?? [],
				// `next_cursor` is present but empty on the last page, so truncation is
				// the flag that ends the walk.
				cursor: data?.is_truncated ? data.next_cursor : undefined,
			}),
			() => this.#ctx.deadlineFor(opts),
			this.#ctx.shouldThrow(opts),
			this.#ctx.client,
			this.#ctx.defaults.retries,
		);
	}

	/**
	 * List the currently advertised low-cardinality stream-label names available to
	 * {@link Logs.fieldValues}. The current set includes `service_name`,
	 * `severity_text`, `scope_name`, and `entity_type`; these are the same names exposed
	 * by `loki.labels`, not a scan of attributes stored on this branch.
	 *
	 * @apiCall GET /projects/{project_id}/branches/{branch_id}/logs/fields
	 */
	fields(params: LogsFieldsParams): Promise<Outcome<string[], DThrow>>;
	fields<Throw extends boolean = DThrow>(
		params: LogsFieldsParams,
		opts: CallOptions<Throw>,
	): Promise<Outcome<string[], Throw>>;
	fields(
		params: LogsFieldsParams,
		opts?: CallOptions,
	): Promise<string[] | NeonResult<string[]>> {
		const invalid = validateParams(params, "logs.fields", {
			projectId: "string",
			branchId: "string",
		});
		if (invalid) {
			return invalidParamsResult<string[]>(
				invalid,
				this.#ctx.shouldThrow(opts),
			);
		}
		const { projectId, branchId } = params;
		return this.#ctx.run(
			opts,
			(client, signal) =>
				listProjectBranchLogFields({
					client,
					path: { project_id: projectId, branch_id: branchId },
					throwOnError: false,
					signal,
				}),
			(data) => data.fields,
		);
	}

	/**
	 * List the distinct values for one advertised low-cardinality stream label, for use
	 * as a filter. `fieldName` must be one of the names {@link Logs.fields} reports; an
	 * unadvertised name is rejected with `unknown_field`, while an advertised label
	 * with no matches returns an empty list. The enumerable set and the set
	 * {@link Logs.query} can filter on overlap rather than nest: `source` is a filter
	 * but is not enumerable, and
	 * `entity_type` is enumerable but is not a filter.
	 *
	 * The whole response is returned rather than the bare values because
	 * `is_truncated` reports when values are an arbitrary subset. Narrowing the window
	 * or `source` can reduce results but does not guarantee a complete value list.
	 *
	 * @apiCall GET /projects/{project_id}/branches/{branch_id}/logs/fields/{field_name}/values
	 */
	fieldValues(
		params: LogsFieldValuesParams,
	): Promise<Outcome<ProjectBranchLogFieldValuesResponse, DThrow>>;
	fieldValues<Throw extends boolean = DThrow>(
		params: LogsFieldValuesParams,
		opts: CallOptions<Throw>,
	): Promise<Outcome<ProjectBranchLogFieldValuesResponse, Throw>>;
	fieldValues(
		params: LogsFieldValuesParams,
		opts?: CallOptions,
	): Promise<
		| ProjectBranchLogFieldValuesResponse
		| NeonResult<ProjectBranchLogFieldValuesResponse>
	> {
		const invalid = validateParams(params, "logs.fieldValues", {
			projectId: "string",
			branchId: "string",
			fieldName: "string",
		});
		if (invalid) {
			return invalidParamsResult<ProjectBranchLogFieldValuesResponse>(
				invalid,
				this.#ctx.shouldThrow(opts),
			);
		}
		const { projectId, branchId, fieldName, ...query } = params;
		return this.#ctx.run(
			opts,
			(client, signal) =>
				listProjectBranchLogFieldValues({
					client,
					path: {
						project_id: projectId,
						branch_id: branchId,
						field_name: fieldName,
					},
					query,
					throwOnError: false,
					signal,
				}),
			(data) => data,
		);
	}
}
