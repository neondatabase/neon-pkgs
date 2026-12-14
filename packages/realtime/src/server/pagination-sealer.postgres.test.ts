import {
	PostgreSqlContainer,
	type StartedPostgreSqlContainer,
} from "@testcontainers/postgresql";
import { Client } from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";

import fixture from "../../fixtures/pagination-conformance.json";
import {
	bindPaginationOrdering,
	createPaginationOrdering,
} from "../client/pagination/ordering.js";
import { createParserRegistry } from "../client/postgres/parsers.js";
import type { LiveQueryColumn } from "../client/types.js";
import { paginationColumns } from "../pagination/demand.js";
import { createPaginationSubsetSealer } from "./pagination-sealer.js";
import type { RawSqlQuery } from "./raw-sql.js";

let container: StartedPostgreSqlContainer | undefined;
let client: Client | undefined;
let columns: LiveQueryColumn[];
let rows: Record<string, unknown>[];

beforeAll(async () => {
	container = await new PostgreSqlContainer(
		process.env.REALTIME_CONFORMANCE_PG_IMAGE ?? "postgres:18-alpine",
	).start();
	client = new Client({ connectionString: container.getConnectionUri() });
	await client.connect();
	await client.query(`
		CREATE TEMP TABLE items (
			id int4 PRIMARY KEY, priority int2, rank int4, flag bool,
			name text, label varchar(100), token uuid
		);
		CREATE TEMP VIEW __parent AS
			SELECT *, name AS "quoted""name", rank + id AS "computed rank" FROM items;
	`);
	for (const row of fixture.rows) {
		await client.query(
			"INSERT INTO items VALUES ($1, $2, $3, $4, $5, $6, $7)",
			[
				row.id,
				row.priority,
				row.rank,
				row.flag,
				row.name,
				row.label,
				row.token,
			],
		);
	}
	const result = await client.query("SELECT * FROM __parent");
	rows = result.rows;
	columns = result.fields.map((field) => ({
		name: field.name,
		type_oid: field.dataTypeID,
		typmod: field.dataTypeModifier,
		codec: "pg_text",
	}));
});

afterAll(async () => {
	try {
		await client?.end();
	} finally {
		await container?.stop();
	}
});

it.each(
	fixture.suites.flatMap((suite) =>
		suite.cases.map((entry) => ({
			label: `${suite.label}/after-${entry.afterId ?? "start"}`,
			ordering: suite.ordering,
			...entry,
		})),
	),
)("matches PostgreSQL for $label", async ({ ordering, afterId, expected }) => {
	if (!client) throw new Error("Missing PostgreSQL fixture");
	const order = bindPaginationOrdering(
		createPaginationOrdering(paginationColumns(ordering)),
		columns,
		createParserRegistry(undefined),
	);
	const after =
		afterId === null ? null : rows.find((row) => row.id === afterId);
	if (after === undefined) throw new Error("Missing fixture boundary row");
	const local = [...rows]
		.sort(order.compare)
		.filter((row) => after === null || order.compare(row, after) > 0)
		.slice(0, fixture.pageSize)
		.map((row) => String(row.id));
	expect(local).toEqual(expected);

	let compiled: RawSqlQuery<unknown> | undefined;
	const seal = createPaginationSubsetSealer({
		sealSubset: async (query) => {
			compiled = query;
			return {
				capability: "fixture",
				parentQueryFingerprint: "0".repeat(64),
				expiresAt: 1,
			};
		},
	});
	const demand = order.createDemand({ after, limit: fixture.pageSize });
	await seal(JSON.parse(JSON.stringify(demand)));
	if (!compiled)
		throw new Error("Pagination helper did not compile a subset");
	const result = await client.query<{ id: number }>(
		compiled.sql,
		compiled.parameters.map((parameter) => parameter.value),
	);
	expect(result.rows.map((row) => String(row.id))).toEqual(expected);
});
