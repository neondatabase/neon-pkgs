import type { LoadSubsetOptions } from "@tanstack/db";

import type { EncodedLiteral } from "./literals.js";

/** Only semantic loading demand crosses the application's transport. */
export type SubsetDemand = Readonly<
	Pick<LoadSubsetOptions, "where" | "orderBy" | "limit" | "offset" | "cursor">
>;

export type SerializedExpression =
	| { readonly type: "ref"; readonly path: readonly string[] }
	| { readonly type: "val"; readonly value: EncodedLiteral }
	| {
			readonly type: "func";
			readonly name: string;
			readonly args: readonly SerializedExpression[];
	  };

export interface DemandData<Expression, Comparison> {
	readonly where?: Expression;
	readonly orderBy?: readonly {
		readonly expression: Expression;
		readonly compareOptions: Comparison;
	}[];
	readonly limit?: number;
	readonly offset?: number;
	readonly cursor?: {
		readonly whereFrom: Expression;
		readonly whereCurrent: Expression;
		readonly lastKey?: string | number;
	};
}

export interface SerializedComparison {
	readonly direction: "asc" | "desc";
	readonly nulls: "first" | "last";
	readonly stringSort?: "lexical" | "locale";
	readonly locale?: string;
	readonly localeOptions?: Readonly<Record<string, string | boolean>>;
}

/** SDK-owned, versioned JSON payload. Applications forward it unchanged. */
export interface SerializedSubsetDemand {
	readonly version: 1;
	readonly demand: DemandData<SerializedExpression, SerializedComparison>;
}
