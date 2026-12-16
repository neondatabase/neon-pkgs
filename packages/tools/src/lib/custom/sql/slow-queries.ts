import * as z from "zod";
import {
	bindTool,
	publishedId,
	type ToolClientOptions,
} from "../../ergonomic/bind.js";
import {
	branchIdField,
	computeIdField,
	databaseNameField,
	projectIdField,
	resolveConnection,
	sqlClient,
	sqlMetadata,
} from "./connection.js";
import { readWithExtension } from "./extensions.js";
import { WORKLOAD_STATEMENTS_FILTER } from "./inspect/queries.js";

export const listSlowQueriesInputSchema = z.strictObject({
	project_id: projectIdField,
	branch_id: branchIdField,
	database_name: databaseNameField,
	compute_id: computeIdField,
	limit: z
		.number()
		.default(10)
		.describe("Maximum number of queries to return."),
	min_execution_time: z
		.number()
		.default(1000)
		.describe("Ignored; results are not filtered by time."),
});

const SLOW_QUERIES_SQL = `
	SELECT /* neon inspect */
		query,
		calls,
		total_exec_time,
		mean_exec_time,
		rows,
		shared_blks_hit,
		shared_blks_read,
		shared_blks_written,
		shared_blks_dirtied,
		temp_blks_read,
		temp_blks_written,
		wal_records,
		wal_fpi,
		wal_bytes
	FROM pg_stat_statements s
	JOIN pg_database d ON d.oid = s.dbid
	WHERE d.datname = current_database()
	AND query NOT LIKE '%pg_stat_statements%'
	AND query NOT LIKE '%EXPLAIN%'
	AND ${WORKLOAD_STATEMENTS_FILTER}
	ORDER BY mean_exec_time DESC
	LIMIT $1;
`;

const listSlowQueriesOutputSchema = z.looseObject({
	slow_queries: z
		.array(z.looseObject({ query: z.unknown(), calls: z.unknown() }))
		.describe(
			"pg_stat_statements entries: query, calls, timings in ms, rows, and block and WAL counters.",
		),
	total_queries_found: z.number(),
});

export const listSlowQueriesTool = (options: ToolClientOptions) =>
	bindTool(
		options,
		{
			operationId: "queries.listSlow",
			id: publishedId("queries.listSlow"),
			title: "List Slow Queries",
			description:
				"Lists this database's queries from pg_stat_statements, slowest mean execution time first, leaving out Neon's own setup and session-reset statements. For sizes, indexes, locks, cache, bloat, or replication, use {{database.inspect}}.",
			inputSchema: listSlowQueriesInputSchema,
			outputSchema: listSlowQueriesOutputSchema,
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: false,
				openWorldHint: false,
			},
			requiresApproval: false,
			metadata: sqlMetadata(true),
		},
		async (neonClient, input, signal, context) => {
			const connection = await resolveConnection(
				neonClient,
				input,
				context,
				signal,
			);
			const sql = sqlClient(connection.uri, signal);
			const slowQueries = await readWithExtension(
				sql,
				{
					extension: "pg_stat_statements",
					needs: "Listing slow queries",
					databaseName: connection.databaseName,
				},
				sql.query(SLOW_QUERIES_SQL, [input.limit]),
			);
			const formatted = slowQueries.map((query) => ({
				query: query.query,
				calls: query.calls,
				total_exec_time_ms: query.total_exec_time,
				mean_exec_time_ms: query.mean_exec_time,
				rows: query.rows,
				shared_blocks: {
					hit: query.shared_blks_hit,
					read: query.shared_blks_read,
					written: query.shared_blks_written,
					dirtied: query.shared_blks_dirtied,
				},
				temp_blocks: {
					read: query.temp_blks_read,
					written: query.temp_blks_written,
				},
				wal: {
					records: query.wal_records,
					full_page_images: query.wal_fpi,
					bytes: query.wal_bytes,
				},
			}));
			return {
				slow_queries: formatted,
				total_queries_found: formatted.length,
			};
		},
	);
