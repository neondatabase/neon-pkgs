import type {
	RealtimeSubsetContext,
	RealtimeSubsetTypes,
} from "@neon/realtime/server";
import type { ColumnsSelection } from "drizzle-orm";
import {
	getViewConfig,
	type PgSelectQueryBuilderBase,
	type PgView,
	type PgViewWithSelection,
	pgView,
	QueryBuilder,
} from "drizzle-orm/pg-core";
import type { PgSelectQueryBuilderHKT } from "drizzle-orm/pg-core/query-builders/select.types";
import type { TypedQueryBuilder } from "drizzle-orm/query-builders/query-builder";
import type {
	AddAliasToSelection,
	GetSelectTableSelection,
} from "drizzle-orm/query-builders/select.types";
import type { ConcretePgSelectQuery } from "./compat.js";

type ContextFor<Parent> =
	Parent extends TypedQueryBuilder<infer Selection extends ColumnsSelection>
		? DrizzleContext<Selection>
		: never;

type FieldsFor<Selection extends ColumnsSelection> = AddAliasToSelection<
	Selection,
	"__parent",
	"pg"
>;
type RelationFor<Selection extends ColumnsSelection> = PgView<
	"__parent",
	false,
	FieldsFor<Selection>
>;
type DrizzleContext<Selection extends ColumnsSelection> = RealtimeSubsetContext<
	PgViewWithSelection<"__parent", false, FieldsFor<Selection>>,
	PgSelectQueryBuilderBase<
		PgSelectQueryBuilderHKT,
		"__parent",
		GetSelectTableSelection<RelationFor<Selection>>,
		"single"
	>,
	FieldsFor<Selection>
>;

/** @internal Preserves a concrete Drizzle parent's selected fields. */
export interface DrizzleSubsetTypes extends RealtimeSubsetTypes {
	readonly context: ContextFor<this["parent"]>;
}

export function createDrizzleSubsetContext<
	Parent extends ConcretePgSelectQuery,
>(parent: Parent): ContextFor<Parent> {
	if (
		!("getSQL" in parent) ||
		typeof parent.getSQL !== "function" ||
		!("getSelectedFields" in parent) ||
		typeof parent.getSelectedFields !== "function"
	) {
		throw new Error(
			"Drizzle subset construction requires a native PostgreSQL select builder",
		);
	}
	return createContext(
		parent as unknown as TypedQueryBuilder<ColumnsSelection>,
	) as ContextFor<Parent>;
}

function createContext<Selection extends ColumnsSelection>(
	parent: TypedQueryBuilder<Selection>,
): DrizzleContext<Selection> {
	const source = pgView("__parent").as(parent);
	type Fields = FieldsFor<Selection>;
	const fields = getViewConfig(source).selectedFields as Fields;
	const relation: PgView<"__parent", false, Fields> = source;
	return {
		source,
		fields,
		createQuery: () => new QueryBuilder().select().from(relation),
	};
}
