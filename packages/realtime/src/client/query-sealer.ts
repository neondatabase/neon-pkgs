import type { SealedLiveQuery } from "./sealed-query.js";
import {
	isSealedSubsets,
	isSealedValue,
	type QuerySealingRequest,
	type QuerySealingTransport,
} from "./sealing.js";
import type { QuerySealer } from "./types.js";

/**
 * Build shared-endpoint envelopes and delegate each request to application code.
 * The callback owns transport and authentication; no HTTP client is installed.
 * Demand is forwarded unchanged. Supply a typed transport to infer its format
 * and the parent's row type, including through framework RPC clients.
 */
export function createQuerySealer<Row, Demand = unknown>(
	transport: QuerySealingTransport<Row, Demand>,
): Required<QuerySealer<Row, Demand>>;
export function createQuerySealer<Row>(
	transport: QuerySealingTransport<Row, never>,
): Required<QuerySealer<Row, never>>;
export function createQuerySealer<Row, Demand = unknown>(
	transport:
		| QuerySealingTransport<Row, Demand>
		| QuerySealingTransport<Row, never>,
): Required<QuerySealer<Row, Demand>> {
	// Parent-only transports have Demand = never in the public overload. Their
	// subset method cannot be called by typed consumers.
	const send = transport as QuerySealingTransport<Row, Demand>;
	return {
		async seal(options = {}) {
			throwIfAborted(options.signal);
			const result = await send({ type: "query" }, options);
			throwIfAborted(options.signal);
			if (!isSealedValue(result, "queryFingerprint")) {
				throw new Error(
					"Expected a sealed parent query from the sealing transport",
				);
			}
			return result as SealedLiveQuery<Row>;
		},
		async sealSubset({ demand, signal }) {
			throwIfAborted(signal);
			const result = await send(
				{ type: "subset", demand } as QuerySealingRequest<Demand>,
				{ signal },
			);
			throwIfAborted(signal);
			if (!isSealedSubsets<Row>(result)) {
				throw new Error(
					"Expected a nonempty array of sealed subsets from the sealing transport",
				);
			}
			return result;
		},
	};
}

function throwIfAborted(signal?: AbortSignal) {
	if (signal?.aborted) {
		throw (
			signal.reason ??
			Object.assign(new Error("Sealing request aborted"), {
				name: "AbortError",
			})
		);
	}
}
