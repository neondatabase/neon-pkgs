import { describeTransportFailure, type NeonClient } from "@neon/sdk";
import {
	NeonDbError,
	type NeonQueryFunction,
	NeonQueryPromise,
	neon,
	types,
} from "@neondatabase/serverless";
import * as z from "zod";
import { pathInputDescriptions } from "../../../descriptions.gen.js";
import { NeonToolCallerError } from "../../caller-error.js";
import type {
	NeonToolExecutionContext,
	NeonToolMetadataInput,
} from "../../operation.js";

export const NEON_DEFAULT_DATABASE_NAME = "neondb";

/**
 * `readOnlySafe` for a tool that runs caller SQL means it runs one statement
 * in its own `READ ONLY` transaction when `readOnly` is set.
 */
export const sqlMetadata = (readOnlySafe: boolean): NeonToolMetadataInput => ({
	method: "SQL",
	path: "/projects/{project_id}/connection_uri",
	stability: "stable",
	deprecated: false,
	tags: ["SQL"],
	readOnlySafe,
});

export const DATABASE_NAME_DESCRIPTION = `Database name. Omit for ${NEON_DEFAULT_DATABASE_NAME}, else the first database.`;

export const projectIdField = z
	.string()
	.describe(pathInputDescriptions.project_id);

export const branchIdField = z
	.string()
	.optional()
	.describe(
		`${pathInputDescriptions.branch_id} Omit it for the default branch.`,
	);

export const databaseNameField = z
	.string()
	.optional()
	.describe(DATABASE_NAME_DESCRIPTION);

export const roleNameField = z
	.string()
	.optional()
	.describe("Postgres role to log in as. Omit for the database owner.");

export const COMPUTE_ID_DESCRIPTION =
	"Compute endpoint id (ep-...). Omit for the read-write compute.";

export const computeIdField = z
	.string()
	.optional()
	.describe(COMPUTE_ID_DESCRIPTION);

export interface ConnectionTarget {
	project_id: string;
	branch_id?: string;
	database_name?: string;
	role_name?: string;
	compute_id?: string;
	/** Defaults to `true`, as in `@neon/sdk`. */
	pooled?: boolean;
}

export interface ResolvedConnection {
	uri: string;
	projectId: string;
	/**
	 * Absent when the database and role were given without a branch: the
	 * connection URI API then picks the default branch.
	 */
	branchId?: string;
	databaseName: string;
	roleName: string;
	computeId?: string;
}

type BranchDatabase = { name: string; owner_name: string };

/** `neondb` when the branch has it, otherwise the first database. */
export const defaultDatabase = async (
	neonClient: NeonClient<true>,
	ids: { projectId: string; branchId: string },
	signal?: AbortSignal,
) =>
	pickDefaultDatabase(
		await neonClient.postgres.databases.list(ids, { signal }),
	);

const noDatabases = () =>
	new NeonToolCallerError("No databases found in your project branch");

const pickDefaultDatabase = (
	databases: readonly BranchDatabase[],
): BranchDatabase => {
	const first = databases[0];
	if (first === undefined) throw noDatabases();
	return (
		databases.find(
			(database) => database.name === NEON_DEFAULT_DATABASE_NAME,
		) ?? first
	);
};

/** A branch can hold hundreds of databases. */
const LISTED_DATABASES_LIMIT = 20;

/**
 * Every branch has a `postgres` database that `pg_database` lists and the Neon
 * API does not, so the API cannot name its owner.
 */
const findNamedDatabase = (
	databases: readonly BranchDatabase[],
	databaseName: string,
): BranchDatabase => {
	const database = databases.find(({ name }) => name === databaseName);
	if (database !== undefined) return database;
	if (databases.length === 0) throw noDatabases();
	const shown = databases
		.slice(0, LISTED_DATABASES_LIMIT)
		.map(({ name }) => `"${name}"`)
		.join(", ");
	const hidden = databases.length - LISTED_DATABASES_LIMIT;
	const listed = hidden > 0 ? `${shown}, and ${hidden} more` : shown;
	const problem =
		databaseName === "postgres"
			? 'Neon reserves the "postgres" database and does not list it on this branch.'
			: `The Neon API does not list database "${databaseName}" on this branch.`;
	throw new NeonToolCallerError(
		`${problem} Pass one of the branch's databases as database_name: ${listed}.`,
	);
};

/**
 * Resolves the connection every SQL tool uses, and the URI `postgres.connectionString`
 * returns. The URI embeds a role password, so the SQL tools keep it inside the tool.
 */
export const resolveConnection = async (
	neonClient: NeonClient<true>,
	target: ConnectionTarget,
	context: NeonToolExecutionContext,
	signal?: AbortSignal,
): Promise<ResolvedConnection> => {
	const projectId = target.project_id;
	let roleName = target.role_name;
	const pinnedRole = context.postgresRole;
	if (pinnedRole !== undefined) {
		if (roleName !== undefined && roleName !== pinnedRole) {
			throw new NeonToolCallerError(
				`This connection is pinned to Postgres role "${pinnedRole}"; role_name "${roleName}" is not allowed.`,
			);
		}
		roleName = pinnedRole;
	}

	let branchId = target.branch_id;
	let databaseName = target.database_name;
	if (databaseName === undefined || roleName === undefined) {
		branchId ??= (
			await neonClient.branches.getDefault({ projectId }, { signal })
		).id;
		const databases = await neonClient.postgres.databases.list(
			{ projectId, branchId },
			{ signal },
		);
		if (databaseName === undefined) {
			const database = pickDefaultDatabase(databases);
			databaseName = database.name;
			roleName ??= database.owner_name;
		} else {
			roleName = findNamedDatabase(databases, databaseName).owner_name;
		}
	}

	const uri = await neonClient.postgres.connectionString(
		{
			projectId,
			...(branchId === undefined ? {} : { branchId }),
			databaseName,
			roleName,
			...(target.compute_id === undefined
				? {}
				: { endpointId: target.compute_id }),
			...(target.pooled === undefined ? {} : { pooled: target.pooled }),
		},
		{ signal },
	);
	return {
		uri,
		projectId,
		...(branchId === undefined ? {} : { branchId }),
		databaseName,
		roleName,
		...(target.compute_id === undefined
			? {}
			: { computeId: target.compute_id }),
	};
};

/** The request to the SQL endpoint got no response, so Postgres never answered. */
export const isSqlTransportFailure = (error: NeonDbError): boolean =>
	error.sourceError !== undefined;

// The SQL endpoint sends response headers only once the statement finishes.
const STATEMENT_OUTLASTED_REQUEST =
	"The statement did not finish before the SQL-over-HTTP request stopped waiting for a response (300 seconds by default in Node's fetch), so the request ended and Neon stopped the statement. A statement that changes data may or may not have taken effect; check with a read query before you run it again. Run a statement that needs longer over a direct Postgres connection, such as psql or a Postgres driver with the branch's connection string.";

// The driver's message stops at `fetch failed`; the reason is on its cause.
const withTransportReason = (error: unknown, signal?: AbortSignal) => {
	if (
		!(error instanceof NeonDbError) ||
		!isSqlTransportFailure(error) ||
		signal?.aborted
	) {
		return error;
	}
	const reason = describeTransportFailure(error.sourceError);
	if (reason === "UND_ERR_HEADERS_TIMEOUT") {
		return new NeonToolCallerError(STATEMENT_OUTLASTED_REQUEST, {
			cause: error,
		});
	}
	const described = new NeonDbError(
		`Network error: no response received from the database's SQL endpoint (${reason}). Retrying a read is safe; a statement that changes data may or may not have run, so check its effect with a read query before you retry it.`,
	);
	described.sourceError = error.sourceError;
	described.cause = error.sourceError;
	return described;
};

const TEXT_ARRAY_OID: number = 1009;
const DATE_ARRAY_OID: number = 1182;
const TIMESTAMP_ARRAY_OID: number = 1115;
const TIMESTAMPTZ_ARRAY_OID: number = 1185;

const parseTextArray = (text: string): unknown =>
	types.getTypeParser(TEXT_ARRAY_OID)(text);

/**
 * Postgres timestamps reach year 294276 and accept `infinity`; a JavaScript Date stops at
 * 275760. The driver turns those values into an Invalid Date, which cannot be serialized,
 * or `Infinity`, which JSON turns into null, so they keep the text Postgres sent.
 */
const parseTimestamptz = (text: string): unknown => {
	const value = types.getTypeParser(types.builtins.TIMESTAMPTZ)(text);
	return value instanceof Date && !Number.isNaN(value.getTime())
		? value
		: text;
};

const mapArrayElements = (
	value: unknown,
	parse: (text: string) => unknown,
): unknown => {
	if (Array.isArray(value)) {
		return value.map((element) => mapArrayElements(element, parse));
	}
	return typeof value === "string" ? parse(value) : value;
};

const keepText = (text: string): string => text;

/**
 * A `date` or `timestamp` carries no time zone, and the driver reads one into a Date in
 * the host's zone, so those keep the text Postgres sent.
 */
const dateTimeParsers = new Map<number, (text: string) => unknown>([
	[types.builtins.DATE, keepText],
	[DATE_ARRAY_OID, parseTextArray],
	[types.builtins.TIMESTAMP, keepText],
	[TIMESTAMP_ARRAY_OID, parseTextArray],
	[types.builtins.TIMESTAMPTZ, parseTimestamptz],
	[
		TIMESTAMPTZ_ARRAY_OID,
		(text) => mapArrayElements(parseTextArray(text), parseTimestamptz),
	],
]);

export const sqlTypes: typeof types = {
	...types,
	getTypeParser: (oid, format) =>
		dateTimeParsers.get(oid) ?? types.getTypeParser(oid, format),
};

/**
 * Leaves every value as the text Postgres sent. A result can hold far more rows than a
 * tool returns, so `parseRows` applies `sqlTypes` only to the rows that are kept.
 */
export const unparsedTypes: typeof types = {
	...types,
	getTypeParser: () => keepText,
};

type SqlClient = Pick<NeonQueryFunction<false, false>, "query" | "transaction">;

/**
 * `neon()` ignores a `types` option and reads it only per query, so `query` adds the
 * parsers to each call; `transaction` reads them from each query it is given.
 */
export const sqlClient = (uri: string, signal?: AbortSignal): SqlClient => {
	const sql = neon(
		uri,
		signal === undefined ? {} : { fetchOptions: { signal } },
	);
	const reportTransport = <T>(pending: Promise<T>) =>
		pending.catch((error: unknown) => {
			throw withTransportReason(error, signal);
		});
	return {
		query: (text, params, options) => {
			const pending = sql.query(text, params, {
				types: sqlTypes,
				...options,
			});
			return new NeonQueryPromise(
				(data, opts) => reportTransport(pending.execute(data, opts)),
				pending.queryData,
				pending.opts,
			);
		},
		transaction: (queries, options) =>
			reportTransport(sql.transaction(queries, options)),
	};
};
