import type { RealtimeSubsetTypes } from "@neon/realtime/server";
import {
	DummyDriver,
	Kysely,
	PostgresAdapter,
	PostgresIntrospector,
	PostgresQueryCompiler,
	sql,
} from "kysely";

type ContextFor<Parent> = Parent extends {
	readonly expressionType: infer Row | undefined;
}
	? ReturnType<typeof createContext<Row>>
	: never;

/** @internal Preserves a concrete Kysely parent's output row. */
export interface KyselySubsetTypes extends RealtimeSubsetTypes {
	readonly context: ContextFor<this["parent"]>;
}

export function createKyselySubsetContext<Parent>(
	_: Parent,
): ContextFor<Parent> {
	return createContext<unknown>() as ContextFor<Parent>;
}

function createContext<Row>() {
	const source = sql<Row>`${sql.table("__parent")}`.as("__parent");
	// Kysely documents DummyDriver for SQL construction without a connection.
	const db = new Kysely<{ __parent: Row }>({
		dialect: {
			createAdapter: () => new PostgresAdapter(),
			createDriver: () => new DummyDriver(),
			createIntrospector: (db) => new PostgresIntrospector(db),
			createQueryCompiler: () => new PostgresQueryCompiler(),
		},
	});
	return {
		source,
		fields: undefined,
		createQuery: () => db.selectFrom(source).selectAll(),
	};
}
