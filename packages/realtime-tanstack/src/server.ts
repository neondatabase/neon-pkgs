import type { NonEmptyArray, SealedSubset } from "@neon/realtime/client";
import type { RawSqlQuery } from "@neon/realtime/server";

import { decodeSubsetDemand } from "./subset-demand/codec.js";
import { subsetReads } from "./subset-demand/reads.js";
import { compileSubsetRead } from "./subset-demand/sql.js";
import type {
	SerializedSubsetDemand,
	SubsetDemand,
} from "./subset-demand/types.js";

export type {
	SerializedSubsetDemand,
	SubsetDemand,
} from "./subset-demand/types.js";

export type ValidateSubsetFn = (demand: SubsetDemand) => void | Promise<void>;

/** Runtime validator with type-only input metadata for framework adapters. */
export type SubsetSealer<Row> = ((
	demand: unknown,
) => Promise<NonEmptyArray<SealedSubset<Row>>>) & {
	/** @internal Absent at runtime; preserves typed RPC request bodies. */
	readonly __demand?: SerializedSubsetDemand;
};

/**
 * Bind TanStack loading demand to an application-authorized parent. Authenticate
 * before constructing the parent. The optional hook can impose application
 * policy; decoding, expression validation and parameterization always run.
 * Use this directly from a route or compose it with createQueryHandler.
 */
export function createSubsetSealer<Row>(
	query: {
		sealSubset(query: RawSqlQuery<unknown>): Promise<SealedSubset<Row>>;
	},
	options?: { readonly validate?: ValidateSubsetFn },
): SubsetSealer<Row> {
	return async (input: unknown) => {
		const demand = decodeSubsetDemand(input);
		const [first, ...rest] = subsetReads(demand);
		// Capture validated demand before running application code. Mutation in a
		// policy hook cannot rewrite what will be sealed, including Date literals.
		const compiled: NonEmptyArray<RawSqlQuery<unknown>> = [
			compileSubsetRead(first),
			...rest.map(compileSubsetRead),
		];
		await options?.validate?.(demand);
		const [initial, additional] = await Promise.all([
			query.sealSubset(compiled[0]),
			Promise.all(
				compiled.slice(1).map((read) => query.sealSubset(read)),
			),
		]);
		return [initial, ...additional];
	};
}
