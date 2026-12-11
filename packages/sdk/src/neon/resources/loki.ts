import type { CallOptions, RequestContext } from "../context.js";
import { invalidParamsResult, validateParams } from "../params.js";
import type { NeonResult, Outcome } from "../result.js";

/**
 * Time bounds shared by every Loki read. `start` and `end` take RFC 3339 or Unix
 * nanoseconds and stay strings, because a nanosecond timestamp does not fit in a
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
	/** LogQL log query or supported log-volume expression. */
	query: string;
	/** Request categorized per-entry metadata. Unset keeps Loki's pair encoding. */
	includeMetadata?: boolean;
	/** Maximum log lines. The server enforces its own cap. */
	limit?: number;
	/** Log-volume evaluation step, as seconds or a duration. */
	step?: string;
	/** `backward` is newest first. */
	direction?: "forward" | "backward";
} & LokiWindow;

export type LokiLabelsParams = {
	projectId: string;
	branchId: string;
	/** A stream selector without line filters, scoping which streams are read. */
	query?: string;
} & LokiWindow;

export type LokiLabelValuesParams = LokiLabelsParams & { name: string };

/** The `attributes` metadata value, when present, is the original stored string. */
export type LokiEntryMetadata = { structuredMetadata?: Record<string, string> };

/** One stream: its label set and entries with Unix-nanosecond timestamp strings. */
export interface LokiStream {
	stream: Record<string, string>;
	values: (
		| [timestamp: string, line: string]
		| [timestamp: string, line: string, metadata: LokiEntryMetadata]
	)[];
}

/** A log-volume series: Unix-second evaluation timestamps and string counts. */
export interface LokiMatrixSeries {
	metric: Record<string, string>;
	values: [timestamp: number, count: string][];
}

/**
 * The `query_range` body as Loki defines it. There is no continuation cursor. A result
 * holding `limit` lines, or the server's cap (10,000 observed, reached without a
 * `warnings` entry), may be incomplete. Narrowing the window or selector can help,
 * but does not guarantee complete results. Stored timestamps have microsecond precision.
 */
export interface LokiQueryRangeResponse {
	status: "success";
	data:
		| {
				resultType: "streams";
				result: LokiStream[];
				encodingFlags?: string[];
		  }
		| {
				resultType: "matrix";
				result: LokiMatrixSeries[];
				encodingFlags?: string[];
		  };
	warnings?: string[];
}

/** The `labels` and `label/{name}/values` body as Loki defines it. */
export interface LokiLabelsResponse {
	status: "success";
	data: string[];
	warnings?: string[];
}

const SECURITY = [{ scheme: "bearer", type: "http" }] as const;

/**
 * The branch's Loki-compatible read API, `/telemetry/v1/.../loki/api/v1`, on the same
 * origin as the client's `baseUrl`. Returns Loki's response bodies unchanged, including
 * streams grouped by label set, timestamp strings, metadata and server `warnings`.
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
	 * Run a LogQL range query.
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
		const { projectId, branchId, includeMetadata, ...query } = params;
		return this.#get<LokiQueryRangeResponse>(
			opts,
			"/query_range",
			{ project_id: projectId, branch_id: branchId },
			query,
			includeMetadata,
		);
	}

	/**
	 * List the stream labels present on the branch.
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
	 * List the values one stream label carries.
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
		includeMetadata = false,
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
					...(includeMetadata
						? {
								headers: {
									"X-Loki-Response-Encoding-Flags":
										"categorize-labels",
								},
							}
						: {}),
					path,
					query,
					throwOnError: false,
					signal,
				}),
			(data) => data,
		);
	}
}
