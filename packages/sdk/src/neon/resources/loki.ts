import type { CallOptions, RequestContext } from "../context.js";
import { invalidParamsResult, validateParams } from "../params.js";
import type { NeonResult, Outcome } from "../result.js";

/**
 * Time bounds for `queryRange` and `labelValues`. The `labels` endpoint returns its
 * advertised names regardless of these bounds. The default lookback is one hour for
 * `queryRange` and six hours for `labelValues`. `start` and `end` take RFC 3339 or
 * Unix nanoseconds and stay strings, because a nanosecond timestamp does not fit in a
 * JavaScript number.
 */
export interface LokiWindow {
	/** Lookback as a Go duration (`30m`, `24h`), ending at `end` or now. `start` wins. */
	since?: string;
	start?: string;
	/** Defaults to now. */
	end?: string;
}

export type LokiQueryRangeParams = {
	projectId: string;
	branchId: string;
	/**
	 * A supported log query or `sum by (...) (count_over_time(...[range]))` volume query.
	 */
	query: string;
	/** Histogram evaluation interval as seconds or a Prometheus duration (`60`, `1m`). */
	step?: string | number;
	/** Maximum log lines. The server enforces its own cap. */
	limit?: number;
	/** `backward` is newest first. */
	direction?: "forward" | "backward";
} & LokiWindow;

export type LokiLabelsParams = {
	projectId: string;
	branchId: string;
	/** A stream selector applied by `labelValues`; `labels` ignores it and returns advertised names. */
	query?: string;
} & LokiWindow;

export type LokiLabelValuesParams = LokiLabelsParams & { name: string };

/** One stream: its label set, then `[timestamp, line]` pairs with nanosecond timestamps. */
export interface LokiStream {
	stream: Record<string, string>;
	values: [timestamp: string, line: string][];
}

/** One histogram series: its grouping labels and `[Unix seconds, count]` samples. */
export interface LokiMetricSeries {
	metric: Record<string, string>;
	values: [timestamp: number, value: string][];
}

/**
 * Native Loki response for log streams or supported histogram matrices. There is no
 * continuation cursor; a capped log result may be incomplete. Loki includes `warnings`
 * for row-cap truncation, but their absence does not prove the response is complete.
 */
export interface LokiQueryRangeResponse {
	status: "success";
	data:
		| { resultType: "streams"; result: LokiStream[] }
		| { resultType: "matrix"; result: LokiMetricSeries[] };
	warnings?: string[];
}

/** Native `labels` and `label/{name}/values` response body; no SDK continuation cursor is added. */
export interface LokiLabelsResponse {
	status: "success";
	data: string[];
	warnings?: string[];
}

const SECURITY = [{ scheme: "bearer", type: "http" }] as const;

/**
 * The branch's Loki-compatible read API, `/telemetry/v1/.../loki/api/v1`, on the same
 * origin as the client's `baseUrl`. It returns native Loki response bodies unchanged,
 * without SDK normalization. Use `Logs.query` for normalized API v2 records and
 * SDK-managed cursor pagination; it accepts structured filters or raw `logql`. Use
 * `Logs.fields` and `Logs.fieldValues` for API v2 field discovery. Range queries return
 * native `streams` for log queries or a `matrix` for supported volume expressions.
 *
 * `queryRange` and `labelValues` have no continuation cursor. Capped log and label-value
 * results may be incomplete; narrowing the time window or selector can reduce results
 * without guaranteeing completeness. Check `warnings` for row-cap truncation; no
 * warning does not prove completeness. A volume query over its sample limit returns an
 * error.
 *
 * Not part of the Neon OpenAPI spec, so these methods are hand-written over the raw
 * client. Region-gated like the rest of `neon.logs`: outside a telemetry region the
 * server answers `404`.
 */
export class Loki<DThrow extends boolean> {
	readonly #ctx: RequestContext;

	constructor(ctx: RequestContext) {
		this.#ctx = ctx;
	}

	/**
	 * Run a supported log query or `sum by (...) (count_over_time(...[range]))` volume
	 * query and return Loki's native response unchanged, without SDK normalization or a
	 * continuation cursor. Log queries return `streams`; volume queries return `matrix`.
	 * For log queries, a capped result may be incomplete; Loki reports row-cap truncation
	 * in `warnings`, but no warning does not prove completeness. A volume query that
	 * exceeds its sample limit returns an error.
	 * A narrower query or time window can reduce result size without guaranteeing
	 * completeness.
	 * Use `Logs.query` for normalized records and SDK-managed cursor pagination; it also
	 * accepts raw `logql`.
	 *
	 * @apiCall GET /telemetry/v1/projects/{project_id}/branches/{branch_id}/loki/api/v1/query_range
	 */
	queryRange(
		params: LokiQueryRangeParams,
	): Promise<Outcome<LokiQueryRangeResponse, DThrow>>;
	queryRange<Throw extends boolean = DThrow>(
		params: LokiQueryRangeParams,
		opts: CallOptions<Throw>,
	): Promise<Outcome<LokiQueryRangeResponse, Throw>>;
	queryRange(
		params: LokiQueryRangeParams,
		opts?: CallOptions,
	): Promise<LokiQueryRangeResponse | NeonResult<LokiQueryRangeResponse>> {
		const invalid = validateParams(params, "logs.loki.queryRange", {
			projectId: "string",
			branchId: "string",
			query: "string",
		});
		if (invalid) {
			return invalidParamsResult<LokiQueryRangeResponse>(
				invalid,
				this.#ctx.shouldThrow(opts),
			);
		}
		const { projectId, branchId, ...query } = params;
		return this.#get<LokiQueryRangeResponse>(
			opts,
			"/query_range",
			{ project_id: projectId, branch_id: branchId },
			query,
		);
	}

	/**
	 * List the advertised Loki label names in the native `status`/`data` response.
	 * The route returns this list regardless of time bounds and `query`; use
	 * `labelValues` to scope values, or `Logs.fields` for API v2 discovery.
	 *
	 * @apiCall GET /telemetry/v1/projects/{project_id}/branches/{branch_id}/loki/api/v1/labels
	 */
	labels(
		params: LokiLabelsParams,
	): Promise<Outcome<LokiLabelsResponse, DThrow>>;
	labels<Throw extends boolean = DThrow>(
		params: LokiLabelsParams,
		opts: CallOptions<Throw>,
	): Promise<Outcome<LokiLabelsResponse, Throw>>;
	labels(
		params: LokiLabelsParams,
		opts?: CallOptions,
	): Promise<LokiLabelsResponse | NeonResult<LokiLabelsResponse>> {
		const invalid = validateParams(params, "logs.loki.labels", {
			projectId: "string",
			branchId: "string",
		});
		if (invalid) {
			return invalidParamsResult<LokiLabelsResponse>(
				invalid,
				this.#ctx.shouldThrow(opts),
			);
		}
		const { projectId, branchId, ...query } = params;
		return this.#get<LokiLabelsResponse>(
			opts,
			"/labels",
			{ project_id: projectId, branch_id: branchId },
			query,
		);
	}

	/**
	 * List values for an advertised Loki label within the requested time bounds and
	 * optional stream selector. An unadvertised label returns an empty `data` array.
	 * The native response has no continuation cursor; capped results may be incomplete.
	 * Narrowing the window or selector can reduce results but does not guarantee
	 * completeness. Check `warnings` for row-cap truncation; no warning does not prove
	 * completeness. For API v2 values and `is_truncated` metadata, use
	 * `Logs.fieldValues`.
	 *
	 * @apiCall GET /telemetry/v1/projects/{project_id}/branches/{branch_id}/loki/api/v1/label/{name}/values
	 */
	labelValues(
		params: LokiLabelValuesParams,
	): Promise<Outcome<LokiLabelsResponse, DThrow>>;
	labelValues<Throw extends boolean = DThrow>(
		params: LokiLabelValuesParams,
		opts: CallOptions<Throw>,
	): Promise<Outcome<LokiLabelsResponse, Throw>>;
	labelValues(
		params: LokiLabelValuesParams,
		opts?: CallOptions,
	): Promise<LokiLabelsResponse | NeonResult<LokiLabelsResponse>> {
		const invalid = validateParams(params, "logs.loki.labelValues", {
			projectId: "string",
			branchId: "string",
			name: "string",
		});
		if (invalid) {
			return invalidParamsResult<LokiLabelsResponse>(
				invalid,
				this.#ctx.shouldThrow(opts),
			);
		}
		const { projectId, branchId, name, ...query } = params;
		return this.#get<LokiLabelsResponse>(
			opts,
			"/label/{name}/values",
			{ project_id: projectId, branch_id: branchId, name },
			query,
		);
	}

	#get<T>(
		opts: CallOptions | undefined,
		endpoint: string,
		path: Record<string, string>,
		query: Record<string, unknown>,
	): Promise<T | NeonResult<T>> {
		return this.#ctx.run(
			opts,
			(client, signal) =>
				client.get<{ 200: T }, unknown, false>({
					baseUrl: new URL(
						"/telemetry/v1",
						client.getConfig().baseUrl,
					).toString(),
					url: `/projects/{project_id}/branches/{branch_id}/loki/api/v1${endpoint}`,
					security: SECURITY,
					path,
					query,
					throwOnError: false,
					signal,
				}),
			(data) => data,
		);
	}
}
