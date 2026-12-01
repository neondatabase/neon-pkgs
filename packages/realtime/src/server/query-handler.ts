import type { NoInferCompat } from "../client/no-infer.js";
import type { SealedLiveQuery } from "../client/sealed-query.js";
import type { SealedSubset } from "../client/sealed-subset.js";
import {
	isRecord,
	isSealedSubsets,
	type NonEmptyArray,
	type QuerySealingRequest,
	type QuerySealingResponse,
} from "../client/sealing.js";

/** A malformed envelope or unsupported shared-endpoint operation. */
export class QueryRequestError extends Error {
	readonly name = "QueryRequestError";
	constructor(
		readonly code: "INVALID_QUERY_REQUEST" | "SUBSETS_NOT_SUPPORTED",
		message: string,
	) {
		super(message);
	}
}

/**
 * A demand validator/compiler can retain its serialized input type while
 * accepting untrusted data. Framework adapters use the phantom, never a second
 * demand validator. Applications can also pass a normally typed callback.
 */
export type QuerySubsetSealer<Row, Demand = unknown> = ((
	demand: Demand,
) => Promise<NonEmptyArray<SealedSubset<Row>>>) & {
	/** @internal Type-only integration metadata; absent at runtime. */
	readonly __demand?: Demand;
};

/** Framework-independent request dispatcher with retained RPC input typing. */
export interface QueryHandler<Row, Demand = never> {
	(request: unknown): Promise<QuerySealingResponse<Row>>;
	/** @internal Type-only expected input; all runtime input remains untrusted. */
	readonly __request?: QuerySealingRequest<Demand>;
}

/**
 * Bind the standard request envelope to an application-authorized parent.
 * Authenticate and construct the parent before calling this factory. The
 * application or integration validates demand in its subset callback.
 * This helper returns data, leaving HTTP responses and errors to the framework.
 */
export function createQueryHandler<Row, Demand = never>(
	query: { seal(): Promise<SealedLiveQuery<Row>> },
	options?: {
		readonly sealSubset?: QuerySubsetSealer<NoInferCompat<Row>, Demand>;
	},
): QueryHandler<Row, Demand> {
	return async (request: unknown) => {
		if (!isRecord(request) || !Object.hasOwn(request, "type"))
			throw invalidEnvelope();
		if (request.type === "query" && hasOnly(request, ["type"])) {
			return query.seal();
		}
		if (
			request.type !== "subset" ||
			!Object.hasOwn(request, "demand") ||
			!hasOnly(request, ["type", "demand"])
		) {
			throw invalidEnvelope();
		}
		if (!options?.sealSubset) {
			throw new QueryRequestError(
				"SUBSETS_NOT_SUPPORTED",
				"This query handler does not support subset sealing",
			);
		}
		// The callback is the demand-validation boundary, just as a typed route
		// receives untrusted network input before its application validator runs.
		const subsets = await options.sealSubset(request.demand as Demand);
		if (!isSealedSubsets<Row>(subsets)) {
			throw new Error(
				"The subset sealer must return a nonempty array of sealed subsets",
			);
		}
		return subsets;
	};
}

function hasOnly(record: Record<string, unknown>, keys: readonly string[]) {
	return Object.keys(record).every((key) => keys.includes(key));
}

function invalidEnvelope() {
	return new QueryRequestError(
		"INVALID_QUERY_REQUEST",
		'Expected { type: "query" } or { type: "subset", demand }',
	);
}
