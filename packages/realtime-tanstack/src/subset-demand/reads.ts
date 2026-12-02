// Cursor expansion adapted from TanStack DB's Electric integration at
// @tanstack/db@1.0.0-rc.1.1. See THIRD_PARTY_NOTICES.md for the MIT notice.
import type { NonEmptyArray } from "@neon/realtime/client";
import { IR } from "@tanstack/db";

import type { SubsetDemand } from "./types.js";

export type SubsetRead = Readonly<
	Pick<SubsetDemand, "where" | "orderBy" | "limit" | "offset">
>;

/** Translate TanStack's supplied demand; TanStack owns the query plan. */
export function subsetReads(demand: SubsetDemand): NonEmptyArray<SubsetRead> {
	const { cursor, where, orderBy, limit, offset } = demand;
	if (!cursor) return [{ where, orderBy, limit, offset }];
	const withFilter = (boundary: IR.BasicExpression<boolean>) =>
		where ? new IR.Func<boolean>("and", [where, boundary]) : boundary;
	// Load every tie at the cursor, then the limited continuation. The cursor
	// already incorporates the position, so neither read reapplies the offset.
	return [
		{ where: withFilter(cursor.whereCurrent), orderBy },
		{ where: withFilter(cursor.whereFrom), orderBy, limit },
	];
}
