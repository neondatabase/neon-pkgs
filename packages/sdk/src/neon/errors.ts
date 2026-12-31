/**
 * Typed error hierarchy surfaced on the `error` channel of every ergonomic call (and
 * thrown when `throwOnError` is set). All are `Error` subclasses. Each concrete class
 * carries a literal `kind`, so {@link NeonErrorUnion} is a discriminated union: a
 * `kind` check narrows to that class. Every member extends {@link NeonError}, so
 * `instanceof NeonError` still matches all of them.
 */

import type { Operation } from "../client/types.gen.js";

/** Used when a transport failure carries neither an `errno` code nor any message. */
const UNKNOWN_TRANSPORT_REASON = "cause unavailable";

export type NeonErrorKind =
	| "api"
	| "not_found"
	| "auth"
	| "rate_limit"
	| "operation"
	| "timeout"
	| "aborted"
	| "network"
	| "client";

/** The `kind`s an HTTP-response error can carry. */
export type NeonApiErrorKind = "api" | "not_found" | "auth" | "rate_limit";

interface NeonApiErrorInit {
	status: number;
	code?: string;
	requestId?: string;
	cfRay?: string;
	response?: Response;
	body?: unknown;
}

/**
 * Base class for every error the ergonomic layer produces.
 *
 * Every subclass assigns `this.name` as a string literal rather than reading it from the
 * constructor. Bundlers rename classes, so deriving the name at runtime leaves consumers
 * of a minified build with errors called `s` and `r` — unreadable in logs and impossible
 * to group on in an error tracker.
 *
 * The SDK does not construct this class directly; it emits {@link NeonErrorUnion} members.
 */
export class NeonError extends Error {
	readonly kind: NeonErrorKind;

	constructor(
		message: string,
		kind: NeonErrorKind,
		options?: { cause?: unknown },
	) {
		super(message, options);
		this.name = "NeonError";
		this.kind = kind;
	}
}

/** A non-2xx HTTP response from the Neon API. */
export class NeonApiError extends NeonError {
	declare readonly kind: NeonApiErrorKind;
	/** HTTP status code. */
	readonly status: number;
	/** Machine-readable Neon error code (`GeneralError.code`), when present. */
	readonly code?: string;
	/**
	 * Neon request id, when present: `GeneralError.request_id`, else the
	 * `X-Neon-Ret-Request-Id` header, else `X-Request-Id`.
	 */
	readonly requestId?: string;
	/**
	 * Cloudflare Ray ID (`CF-Ray`), when present. A response Cloudflare generated itself,
	 * such as a 524 origin timeout, never reached Neon and carries no `requestId`. Quote
	 * it, with `requestId` when present, in support requests.
	 */
	readonly cfRay?: string;
	/** The raw response, when one was received. */
	readonly response?: Response;
	/** The parsed error body, as returned by the API. */
	readonly body: unknown;

	constructor(message: string, init: NeonApiErrorInit) {
		super(message, "api");
		this.name = "NeonApiError";
		this.status = init.status;
		this.code = init.code;
		this.requestId = init.requestId;
		this.cfRay = init.cfRay;
		this.response = init.response;
		this.body = init.body;
	}
}

/** 404 — the resource does not exist. */
export class NeonNotFoundError extends NeonApiError {
	// Assigned after super() so the runtime kind is not the parent's `"api"`.
	override readonly kind: "not_found" = "not_found";
	constructor(message: string, init: NeonApiErrorInit) {
		super(message, init);
		this.name = "NeonNotFoundError";
	}
}

/** 401/403 — the API key is missing, invalid, or lacks permission. */
export class NeonAuthError extends NeonApiError {
	override readonly kind: "auth" = "auth";
	constructor(message: string, init: NeonApiErrorInit) {
		super(message, init);
		this.name = "NeonAuthError";
	}
}

/** 429 — rate limited (after retries, if enabled, were exhausted). */
export class NeonRateLimitError extends NeonApiError {
	override readonly kind: "rate_limit" = "rate_limit";
	constructor(message: string, init: NeonApiErrorInit) {
		super(message, init);
		this.name = "NeonRateLimitError";
	}
}

/** An awaited Neon operation ended in a non-success terminal state. */
export class NeonOperationError extends NeonError {
	declare readonly kind: "operation";
	/** The id of the operation that failed. */
	readonly operationId: string;
	/** The terminal status reported by the API (`failed` / `error` / `cancelled`). */
	readonly status: string;

	constructor(
		message: string,
		init: { operationId: string; status: string },
	) {
		super(message, "operation");
		this.name = "NeonOperationError";
		this.operationId = init.operationId;
		this.status = init.status;
	}
}

/**
 * A deadline was exceeded — either `requestTimeoutMs` for a request and its retries, or
 * the `wait` budget while polling operations for readiness. Not constructible: use
 * {@link NeonRequestTimeoutError} or {@link NeonWaitTimeoutError}.
 */
export abstract class NeonTimeoutError extends NeonError {
	declare readonly kind: "timeout";
	abstract readonly source: "request" | "wait";
	/** The budget that was exceeded, in ms. */
	readonly timeoutMs: number;

	constructor(message: string, init: { timeoutMs: number }) {
		super(message, "timeout");
		this.name = "NeonTimeoutError";
		this.timeoutMs = init.timeoutMs;
	}
}

/** `requestTimeoutMs` ran out. The call may never have reached the API. */
export class NeonRequestTimeoutError extends NeonTimeoutError {
	override readonly source: "request" = "request";

	constructor(message: string, init: { timeoutMs: number }) {
		super(message, init);
		this.name = "NeonRequestTimeoutError";
	}
}

/** `wait.timeoutMs` ran out. The mutation was accepted; these operations were still running. */
export class NeonWaitTimeoutError extends NeonTimeoutError {
	override readonly source: "wait" = "wait";
	/** Pass to `neon.operations.waitFor` to resume. Each carries `project_id`. */
	readonly operations: readonly Operation[];

	constructor(
		message: string,
		init: { timeoutMs: number; operations: readonly Operation[] },
	) {
		super(message, init);
		this.name = "NeonWaitTimeoutError";
		this.operations = init.operations;
	}
}

/**
 * The caller's `AbortSignal` fired. Distinct from {@link NeonTimeoutError} because nothing
 * went wrong: the caller asked for the work to stop, and the two call for different
 * handling (retry a timeout, don't retry a cancellation).
 *
 * Raised only where the SDK knows the caller cancelled — the call's own deadline, or an
 * already-aborted `signal` on a raw call. A transport failure that merely looks like an
 * abort stays a {@link NeonNetworkError}, since the generated client reports auth,
 * serialization, interceptor and parsing faults through the same channel and an error's
 * name is not evidence about which one occurred.
 */
export class NeonAbortError extends NeonError {
	declare readonly kind: "aborted";
	constructor(message: string, options?: { cause?: unknown }) {
		super(message, "aborted", options);
		this.name = "NeonAbortError";
	}
}

/**
 * A transport-level failure (DNS, connection, abort) — no HTTP response received, or the
 * connection dropped before the response body was complete.
 */
export class NeonNetworkError extends NeonError {
	declare readonly kind: "network";
	/**
	 * The most specific reason the platform gave for the failure — an `errno` code such as
	 * `ECONNRESET` when one is available, otherwise the innermost non-empty message. Read
	 * this instead of matching on {@link message}.
	 */
	readonly reason: string;

	constructor(
		message: string,
		options?: { cause?: unknown; reason?: string },
	) {
		super(message, "network", { cause: options?.cause });
		this.name = "NeonNetworkError";
		this.reason = options?.reason ?? UNKNOWN_TRANSPORT_REASON;
	}
}

/**
 * A failure the SDK detected itself — an ambiguous connection-string selection, an
 * invalid `requestTimeoutMs`, a `noCompute` branch with compute settings, a response
 * missing a field the wrapper needs. `cause` is set when a lower-level error triggered it.
 */
export class NeonClientError extends NeonError {
	declare readonly kind: "client";
	constructor(message: string, options?: { cause?: unknown }) {
		super(message, "client", options);
		this.name = "NeonClientError";
	}
}

/**
 * Every error the SDK emits, as a discriminated union on `kind`. This is the type of
 * `NeonResult`/`RawResult`'s `error` and of what `throwOnError` throws. Every member
 * extends {@link NeonError}, so `instanceof NeonError` still matches all of them.
 */
export type NeonErrorUnion =
	| (NeonApiError & { readonly kind: "api" })
	| NeonNotFoundError
	| NeonAuthError
	| NeonRateLimitError
	| NeonOperationError
	| NeonRequestTimeoutError
	| NeonWaitTimeoutError
	| NeonAbortError
	| NeonNetworkError
	| NeonClientError;

/**
 * Whether `error` is a member of {@link NeonErrorUnion}. Use this in a `catch` after
 * `throwOnError`: `instanceof NeonError` only yields the base class, whose `kind` does
 * not narrow.
 */
export function isNeonError(error: unknown): error is NeonErrorUnion {
	return (
		error instanceof NeonApiError ||
		error instanceof NeonOperationError ||
		error instanceof NeonTimeoutError ||
		error instanceof NeonAbortError ||
		error instanceof NeonNetworkError ||
		error instanceof NeonClientError
	);
}

interface ApiErrorBody {
	message?: string;
	code?: string;
	request_id?: string;
}

function readApiErrorBody(body: unknown): ApiErrorBody {
	if (typeof body !== "object" || body === null) return {};
	const out: ApiErrorBody = {};
	if ("message" in body && typeof body.message === "string")
		out.message = body.message;
	// The Loki read API reports failures as `{ status: "error", error: "<message>" }`.
	else if ("error" in body && typeof body.error === "string")
		out.message = body.error;
	if ("code" in body && typeof body.code === "string") out.code = body.code;
	if ("request_id" in body && typeof body.request_id === "string") {
		out.request_id = body.request_id;
	}
	return out;
}

const SCOPED_KEY_PROJECT = /subject_project_id:"([^"]+)"/;

/**
 * The project a project-scoped API key is limited to, when `body` is the API's refusal of a
 * request outside that project (`GET /projects` included); otherwise `undefined`. Pass a
 * {@link NeonApiError}'s `body`.
 *
 * `GET /auth` reports a project-scoped key as `api_key_org`, the same as an organization key,
 * and the refusal is a 404 that names the project only in its message. That message is the one
 * place the API says which project the key reaches.
 */
export function scopedKeyProjectId(body: unknown): string | undefined {
	const { message } = readApiErrorBody(body);
	return message === undefined
		? undefined
		: SCOPED_KEY_PROJECT.exec(message)?.[1];
}

/**
 * Walk a transport failure's `cause` chain for the most specific description available.
 *
 * `fetch` reports every transport fault as `TypeError: fetch failed` and puts the real
 * reason underneath, sometimes several levels down and sometimes with an empty message and
 * only an `errno` code. Without this, a DNS failure, a reset connection and a redirect the
 * client refused to follow all produce the same sentence.
 */
export function describeTransportFailure(error: unknown): string {
	const seen = new Set<unknown>();
	let current: unknown = error;
	let deepestMessage: string | undefined;

	while (current instanceof Error && !seen.has(current)) {
		seen.add(current);
		if ("code" in current && typeof current.code === "string") {
			return current.code;
		}
		if (current.message) deepestMessage = current.message;
		current = current.cause;
	}

	return deepestMessage ?? UNKNOWN_TRANSPORT_REASON;
}

/**
 * Whether `error` is how `fetch` rejects a read of a response body that did not finish:
 * a `TypeError` when the connection dropped (undici's `terminated`), or an `AbortError` or
 * `TimeoutError` when the request's signal fired. The SDK classifies its own signals from
 * the deadline first, so the names matter for a caller-supplied `fetch` that aborts with
 * `AbortSignal.timeout`. A decoded error body is JSON or text, never an `Error`.
 */
export function isBodyReadFailure(error: unknown): boolean {
	return (
		error instanceof TypeError ||
		(error instanceof Error &&
			(error.name === "AbortError" || error.name === "TimeoutError"))
	);
}

/**
 * At the limit, creating the same branch without `init_source: "schema-only"` succeeds and
 * copies the parent's rows, so the message warns against that way out.
 */
const explainRootBranchLimit = (apiMessage: string): string =>
	`This project has reached its plan's limit on root branches, which are the branches without a parent_id. Schema-only branches and restored snapshots count toward it. To make room, list the branches and ask the user which root branch to delete, or upgrade the plan. The default branch, protected branches, and branches with children can't be deleted. A normal branch doesn't count toward the limit, but it copies the parent's rows, so don't use one in place of a schema-only branch unless the user agrees. Limits per plan: https://neon.com/docs/guides/branching-schema-only (API error: "${apiMessage}")`;

/**
 * Build the right {@link NeonError} subclass from a raw client result. `error` is the
 * decoded error body (Neon `GeneralError`); `response` is present unless the failure was
 * transport-level.
 */
export function toNeonError(
	error: unknown,
	response: Response | undefined,
): NeonErrorUnion {
	// Raised by the client's `requestValidator` before any request was sent, or by its
	// response interceptor for a 2xx HTML page.
	if (error instanceof NeonClientError) return error;
	if (!response) {
		const reason = describeTransportFailure(error);
		return new NeonNetworkError(
			`Network error: no response received from the Neon API (${reason}).`,
			{ cause: error, reason },
		);
	}
	// The generated client reads the body after `fetch` resolved, so a connection that
	// drops mid-body arrives here with the response's headers and status.
	const status = response.status;
	if (isBodyReadFailure(error)) {
		const reason = describeTransportFailure(error);
		return new NeonNetworkError(
			`Network error: the Neon API's ${status} response ended before its body was complete (${reason}).`,
			{ cause: error, reason },
		);
	}

	const parsed = readApiErrorBody(error);
	const apiMessage =
		parsed.message ?? `Neon API request failed with status ${status}.`;
	const message =
		parsed.code === "ROOT_BRANCHES_LIMIT_EXCEEDED"
			? explainRootBranchLimit(apiMessage)
			: apiMessage;
	const init = {
		status,
		code: parsed.code,
		requestId:
			parsed.request_id ??
			response.headers.get("x-neon-ret-request-id") ??
			response.headers.get("x-request-id") ??
			undefined,
		cfRay: response.headers.get("cf-ray") ?? undefined,
		response,
		body: error,
	};

	if (status === 404) return new NeonNotFoundError(message, init);
	if (status === 401 || status === 403)
		return new NeonAuthError(message, init);
	if (status === 429) return new NeonRateLimitError(message, init);
	return new NeonApiError(message, init);
}
