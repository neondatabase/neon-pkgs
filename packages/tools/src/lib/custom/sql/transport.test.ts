import { once } from "node:events";
import {
	createServer,
	type IncomingMessage,
	type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { text } from "node:stream/consumers";
import { NeonDbError, neonConfig } from "@neondatabase/serverless";
import { Effect } from "effect";
import { Agent, type RequestInit, fetch as undiciFetch } from "undici";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createNeonTools } from "../../../index.js";
import { NeonToolCallerError } from "../../caller-error.js";
import { toEffectTools } from "../../effect/tools.js";
import { InspectDiagnosticError } from "./inspect/inspect.js";

const PROJECT = "proj-transport";
const BRANCH = { id: "br-main", default: true };
const DATABASE = { name: "neondb", owner_name: "neondb_owner" };
const CONNECTION_URI = new URL("postgresql://ep-test.example.test/neondb");
CONNECTION_URI.username = DATABASE.owner_name;

const API_ROUTES = new Map<string, unknown>([
	[`/api/v2/projects/${PROJECT}/branches`, { branches: [BRANCH] }],
	[
		`/api/v2/projects/${PROJECT}/branches/${BRANCH.id}/databases`,
		{ databases: [DATABASE] },
	],
	[
		`/api/v2/projects/${PROJECT}/branches/${BRANCH.id}/databases/neondb`,
		{ database: DATABASE },
	],
	[
		`/api/v2/projects/${PROJECT}/connection_uri`,
		{ uri: CONNECTION_URI.href },
	],
]);

const ONE_ROW = {
	fields: [{ name: "one", dataTypeID: 23 }],
	rows: [["1"]],
	command: "SELECT",
	rowCount: 1,
	rowAsArray: true,
};

type SqlAnswer = (
	body: string,
	req: IncomingMessage,
	res: ServerResponse,
) => void;

const dropConnection: SqlAnswer = (_body, req) => {
	req.socket.destroy();
};

let answerSql: SqlAnswer = dropConnection;
const sqlRequests: string[] = [];

const server = createServer((req, res) => {
	const path = (req.url ?? "").split("?")[0] ?? "";
	if (path === "/sql") {
		void text(req).then((body) => {
			sqlRequests.push(body);
			answerSql(body, req, res);
		});
		return;
	}
	const route = API_ROUTES.get(path);
	res.writeHead(route === undefined ? 404 : 200, {
		"content-type": "application/json",
	});
	res.end(JSON.stringify(route ?? { message: `no route for ${path}` }));
});

const defaultFetchEndpoint = neonConfig.fetchEndpoint;
let baseUrl = "";

beforeAll(async () => {
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const { port } = server.address() as AddressInfo;
	baseUrl = `http://127.0.0.1:${port}/api/v2`;
	neonConfig.fetchEndpoint = `http://127.0.0.1:${port}/sql`;
});

afterAll(() => {
	neonConfig.fetchEndpoint = defaultFetchEndpoint;
	server.closeAllConnections();
	server.close();
});

const sqlTools = () =>
	createNeonTools({
		apiKey: "test-key",
		baseUrl,
		tools: [
			"sql.run",
			"sql.runTransaction",
			"database.inspect",
			"queries.listSlow",
		] as const,
	});

const rejection = async (pending: Promise<unknown>) => {
	try {
		await pending;
	} catch (error) {
		return error;
	}
	throw new Error("expected the call to reject");
};

const TRANSPORT_MESSAGE =
	/^Network error: no response received from the database's SQL endpoint \((ECONNRESET|EPIPE|UND_ERR_SOCKET)\)\. Retrying a read is safe; a statement that changes data may or may not have run, so check its effect with a read query before you retry it\.$/;

const expectTransportFailure = (error: unknown) => {
	expect(error).toBeInstanceOf(NeonDbError);
	if (!(error instanceof NeonDbError)) return;
	expect(error.code).toBeUndefined();
	expect(error.message).toMatch(TRANSPORT_MESSAGE);
	expect(error.cause).toBeInstanceOf(TypeError);
	expect(error.cause).toBe(error.sourceError);
};

describe("a SQL endpoint that drops the connection", () => {
	test("sql.run names the transport reason and keeps the fetch failure as cause", async () => {
		answerSql = dropConnection;

		const error = await rejection(
			sqlTools()["sql.run"].execute({
				project_id: PROJECT,
				sql: "select 1",
			}),
		);

		expectTransportFailure(error);
	});

	test("sql.runTransaction names the transport reason", async () => {
		answerSql = dropConnection;

		const error = await rejection(
			sqlTools()["sql.runTransaction"].execute({
				project_id: PROJECT,
				sql_statements: ["select 1", "select 2"],
			}),
		);

		expectTransportFailure(error);
	});

	test("database.inspect reports it as the connection failure, not a broken diagnostic", async () => {
		answerSql = dropConnection;

		const error = await rejection(
			sqlTools()["database.inspect"].execute({
				project_id: PROJECT,
				database_name: "neondb",
				check: "table-sizes",
			}),
		);

		expect(error).not.toBeInstanceOf(InspectDiagnosticError);
		expect(error).toBeInstanceOf(NeonDbError);
		expect(error instanceof NeonDbError && error.message).toMatch(
			/no response received from the database's SQL endpoint \((ECONNRESET|EPIPE|UND_ERR_SOCKET)\)/,
		);
	});

	test("the Effect adapter fails with NeonSqlConnectionError carrying the reason", async () => {
		answerSql = dropConnection;
		const tools = toEffectTools(sqlTools());

		const error = await Effect.runPromise(
			Effect.flip(
				tools["sql.run"].execute({
					project_id: PROJECT,
					sql: "select 1",
				}),
			),
		);

		expect(error._tag).toBe("NeonSqlConnectionError");
		expect(error.message).toMatch(TRANSPORT_MESSAGE);
	});
});

const STATEMENT_OUTLASTED_REQUEST =
	"The statement did not finish before the SQL-over-HTTP request stopped waiting for a response (300 seconds by default in Node's fetch), so the request ended and Neon stopped the statement. A statement that changes data may or may not have taken effect; check with a read query before you run it again. Run a statement that needs longer over a direct Postgres connection, such as psql or a Postgres driver with the branch's connection string.";

const expectStatementOutlastedRequest = (error: unknown) => {
	expect(error).toBeInstanceOf(NeonToolCallerError);
	expect(error).not.toBeInstanceOf(NeonDbError);
	if (!(error instanceof NeonToolCallerError)) return;
	expect(error.message).toBe(STATEMENT_OUTLASTED_REQUEST);
	expect(error.cause).toMatchObject({
		sourceError: { cause: { code: "UND_ERR_HEADERS_TIMEOUT" } },
	});
	expect(error.cause).toBeInstanceOf(NeonDbError);
};

describe("a SQL endpoint that sends no response headers in time", () => {
	// Node's fetch is undici's and waits 300 s for headers; a shorter wait fails the same way.
	const dispatcher = new Agent({ headersTimeout: 200 });
	const defaultFetchFunction = neonConfig.fetchFunction;

	beforeAll(() => {
		neonConfig.fetchFunction = (input: string, init: RequestInit) =>
			undiciFetch(input, { ...init, dispatcher });
	});

	afterAll(async () => {
		neonConfig.fetchFunction = defaultFetchFunction;
		await dispatcher.close();
	});

	const neverAnswer: SqlAnswer = () => {};

	test("sql.run reports the statement outlasting the request as the caller's", async () => {
		answerSql = neverAnswer;

		const error = await rejection(
			sqlTools()["sql.run"].execute({
				project_id: PROJECT,
				sql: "select pg_sleep(600)",
			}),
		);

		expectStatementOutlastedRequest(error);
	});

	test("sql.runTransaction reports it the same way", async () => {
		answerSql = neverAnswer;

		const error = await rejection(
			sqlTools()["sql.runTransaction"].execute({
				project_id: PROJECT,
				sql_statements: ["select 1", "select pg_sleep(600)"],
			}),
		);

		expectStatementOutlastedRequest(error);
	});

	test("the Effect adapter fails with NeonClientError, a caller's error", async () => {
		answerSql = neverAnswer;
		const tools = toEffectTools(sqlTools());

		const error = await Effect.runPromise(
			Effect.flip(
				tools["sql.run"].execute({
					project_id: PROJECT,
					sql: "select pg_sleep(600)",
				}),
			),
		);

		expect(error._tag).toBe("NeonClientError");
		expect(error.message).toBe(STATEMENT_OUTLASTED_REQUEST);
		expect(error.cause).toBeInstanceOf(NeonToolCallerError);
	});
});

describe("answers from the SQL endpoint", () => {
	test("queries.listSlow scopes the ranking to the connected database", async () => {
		let readOnlyHeader: string | string[] | undefined;
		answerSql = (body, req, res) => {
			const schemaRow = {
				...ONE_ROW,
				fields: [{ name: "schema", dataTypeID: 25 }],
				rows: [["Diagnostic Stats"]],
			};
			const slowRow = {
				...ONE_ROW,
				fields: [
					{ name: "query", dataTypeID: 25 },
					{ name: "calls", dataTypeID: 20 },
				],
				rows: [["SELECT pg_sleep($1) AS target_database_marker", "1"]],
			};
			const request = JSON.parse(body);
			const response = request.queries
				? { results: [schemaRow, slowRow] }
				: schemaRow;
			readOnlyHeader = req.headers["neon-batch-read-only"];
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify(response));
		};
		sqlRequests.length = 0;

		const { data } = await sqlTools()["queries.listSlow"].execute({
			project_id: PROJECT,
			database_name: DATABASE.name,
			limit: 1,
		});

		expect(data).toMatchObject({
			slow_queries: [
				{ query: "SELECT pg_sleep($1) AS target_database_marker" },
			],
			total_queries_found: 1,
		});
		expect(readOnlyHeader).toBe("true");
		expect(sqlRequests.map((body) => JSON.parse(body))).toMatchObject([
			{
				query: expect.stringContaining("FROM pg_catalog.pg_extension"),
				params: ["pg_stat_statements"],
			},
			{
				queries: [
					{
						query: expect.stringContaining(
							"set_config('search_path'",
						),
						params: ["Diagnostic Stats"],
					},
					{
						query: expect.stringMatching(
							/JOIN pg_database d ON d\.oid = s\.dbid\s+WHERE d\.datname = current_database\(\)[\s\S]+ORDER BY mean_exec_time DESC\s+LIMIT \$1/,
						),
						params: ["1"],
					},
				],
			},
		]);
	});

	test("a read-only sql.run still composes its statement into a READ ONLY transaction", async () => {
		let readOnlyHeader: string | string[] | undefined;
		answerSql = (_body, req, res) => {
			readOnlyHeader = req.headers["neon-batch-read-only"];
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ results: [ONE_ROW] }));
		};
		sqlRequests.length = 0;

		const { data } = await sqlTools()["sql.run"].execute(
			{ project_id: PROJECT, sql: "select 1 as one" },
			{ readOnly: true },
		);

		expect(data).toMatchObject({ rows: [{ one: 1 }], totalRowCount: 1 });
		expect(sqlRequests).toEqual([
			JSON.stringify({
				queries: [{ query: "select 1 as one", params: [] }],
			}),
		]);
		expect(readOnlyHeader).toBe("true");
	});

	test("a statement Postgres rejected keeps the driver's error and SQLSTATE", async () => {
		answerSql = (_body, _req, res) => {
			res.writeHead(400, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					message: 'column "missing_column" does not exist',
					code: "42703",
					severity: "ERROR",
				}),
			);
		};

		const error = await rejection(
			sqlTools()["sql.run"].execute({
				project_id: PROJECT,
				sql: "select missing_column",
			}),
		);

		expect(error).toBeInstanceOf(NeonDbError);
		expect(error).toMatchObject({
			message: 'column "missing_column" does not exist',
			code: "42703",
		});
	});

	test("a cancelled call keeps the driver's abort failure", async () => {
		const controller = new AbortController();
		answerSql = () => {
			controller.abort();
		};

		const error = await rejection(
			sqlTools()["sql.run"].execute(
				{ project_id: PROJECT, sql: "select pg_sleep(60)" },
				{ signal: controller.signal },
			),
		);

		expect(error).toBeInstanceOf(NeonDbError);
		expect(error instanceof NeonDbError && error.message).toMatch(
			/^Error connecting to database: AbortError/,
		);
	});
});
