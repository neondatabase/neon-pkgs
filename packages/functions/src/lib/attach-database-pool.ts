// node-postgres treats an idle-client pool error with no listener as fatal.
// The pool has already discarded the client; the next checkout replaces it.
// While a client is checked out, the pool does not listen to it at all.

const PG_ADMIN_SHUTDOWN = "57P01";
const IDLE_DISCONNECT_CODES = new Set([
	"ECONNRESET",
	"EPIPE",
	"ETIMEDOUT",
	PG_ADMIN_SHUTDOWN,
]);

const attached = new WeakSet<object>();

const UNEXPECTED_POOL_ERROR =
	"attachDatabasePool: unexpected database pool error";
const CHECKED_OUT_CLIENT_ERROR =
	"attachDatabasePool: a checked-out client lost its connection";
const REPORTER_THREW = "attachDatabasePool: onUnexpectedError threw";
const ALREADY_ATTACHED =
	"attachDatabasePool() was already called for this pool; this onUnexpectedError is ignored. Pass it on the first call.";

export type DatabasePool = {
	on(event: "error", listener: (err: Error) => void): unknown;
};

export type AttachDatabasePoolOptions = {
	onUnexpectedError?: (err: Error) => unknown;
};

type ErrorListener = (this: DatabaseClient, err: Error) => void;

type DatabaseClient = {
	prependListener(event: "error", listener: ErrorListener): unknown;
	off(event: "error", listener: ErrorListener): unknown;
	listenerCount(event: "error"): number;
};

type ClientListener = (client: DatabaseClient) => void;
type ReleaseListener = (err: unknown, client?: DatabaseClient) => void;

/** A node-postgres pool. It emits these events with the client. */
type ClientPool = {
	prependListener(event: "acquire", listener: ClientListener): unknown;
	prependListener(event: "release", listener: ReleaseListener): unknown;
};

function isDatabasePool(value: unknown): value is DatabasePool {
	return (
		typeof value === "object" &&
		value !== null &&
		"on" in value &&
		typeof value.on === "function"
	);
}

function isClientPool(pool: DatabasePool): pool is DatabasePool & ClientPool {
	return (
		"prependListener" in pool && typeof pool.prependListener === "function"
	);
}

function isIdleDisconnect(err: Error): boolean {
	const code =
		"code" in err && typeof err.code === "string" ? err.code : undefined;
	return (
		(code !== undefined && IDLE_DISCONNECT_CODES.has(code)) ||
		err.message === "Connection terminated unexpectedly"
	);
}

function describeValue(value: unknown): string {
	if (value === null) {
		return "null";
	}
	return typeof value;
}

function isPromise(value: unknown): value is Promise<unknown> {
	return (
		typeof value === "object" &&
		value !== null &&
		"then" in value &&
		typeof value.then === "function"
	);
}

function requireDatabasePool(pool: unknown): DatabasePool {
	if (isDatabasePool(pool)) {
		return pool;
	}
	if (typeof pool === "object" && pool !== null) {
		throw new TypeError(
			"attachDatabasePool() requires a node-postgres Pool with an on() method, got an object without one",
		);
	}
	throw new TypeError(
		`attachDatabasePool() requires a node-postgres Pool, got ${describeValue(pool)}`,
	);
}

function resolveOnUnexpectedError(
	options: unknown,
): ((err: Error) => unknown) | undefined {
	if (options === undefined) {
		return undefined;
	}
	if (typeof options !== "object" || options === null) {
		throw new TypeError(
			`attachDatabasePool() options must be an object, got ${describeValue(options)}`,
		);
	}
	if (
		!("onUnexpectedError" in options) ||
		options.onUnexpectedError === undefined
	) {
		return undefined;
	}
	const handler = options.onUnexpectedError;
	if (typeof handler !== "function") {
		throw new TypeError(
			`attachDatabasePool() onUnexpectedError must be a function, got ${typeof handler}`,
		);
	}
	return (err: Error) => handler(err);
}

function reportUnexpectedError(
	message: string,
	err: Error,
	onUnexpectedError: ((err: Error) => unknown) | undefined,
): void {
	if (!onUnexpectedError) {
		console.error(message, err);
		return;
	}
	try {
		const result = onUnexpectedError(err);
		if (isPromise(result)) {
			result.catch((reporterError: unknown) => {
				console.error(message, err);
				console.error(REPORTER_THREW, reporterError);
			});
		}
	} catch (reporterError) {
		console.error(message, err);
		console.error(REPORTER_THREW, reporterError);
	}
}

export function attachDatabasePool(
	pool: DatabasePool,
	options?: AttachDatabasePoolOptions,
): void {
	const databasePool = requireDatabasePool(pool);
	const onUnexpectedError = resolveOnUnexpectedError(options);
	if (attached.has(databasePool)) {
		if (onUnexpectedError) {
			console.warn(ALREADY_ATTACHED);
		}
		return;
	}
	databasePool.on("error", (err) => {
		if (isIdleDisconnect(err)) {
			return;
		}
		reportUnexpectedError(UNEXPECTED_POOL_ERROR, err, onUnexpectedError);
	});

	attached.add(databasePool);
	if (!isClientPool(databasePool)) return;

	const dropped = new WeakSet<DatabaseClient>();
	const onClientError: ErrorListener = function (err) {
		// A dropped connection emits a second error when its socket closes.
		if (dropped.has(this)) return;
		dropped.add(this);
		// Someone else listens, such as the app or `pool.query`.
		if (this.listenerCount("error") > 1) return;
		reportUnexpectedError(CHECKED_OUT_CLIENT_ERROR, err, onUnexpectedError);
	};
	// Not `on`: with that, a pool of @neondatabase/serverless stops sending queries over HTTP.
	databasePool.prependListener("acquire", (client) => {
		client.off("error", onClientError); // pg-pool before 3.6 has no `release` event.
		// First, so that a `once` listener of the app still counts.
		client.prependListener("error", onClientError);
	});
	databasePool.prependListener("release", (_err, client) => {
		client?.off("error", onClientError);
	});
}
