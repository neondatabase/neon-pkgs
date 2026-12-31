// Thin fetch-based client layer over `@neon/sdk` (the official, fetch-native
// Neon SDK). neonctl was originally built on the axios-based
// `@neondatabase/api-client`, whose generated `Api` object exposes one
// positional method per endpoint and resolves to an `AxiosResponse`. This module
// reproduces exactly the subset of `Api` methods neonctl uses, backed by the
// tree-shakeable `@neon/sdk/raw` functions, and returns a small
// `{ data, status, headers }` envelope the call sites destructure.
//
// On a non-2xx response (or a network/timeout failure) it throws a single typed
// {@link NeonApiError}; every call site narrows failures with
// {@link isNeonApiError} and reads `error.status` / `error.data`. There is no
// axios anywhere in neonctl: requests go through the global `fetch`, and this is
// the one place HTTP errors are shaped.

import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import * as raw from "@neon/sdk/raw";

import { type Client, createClient, createConfig } from "@neon/sdk/raw";
import {
	Agent,
	type Dispatcher,
	EnvHttpProxyAgent,
	setGlobalDispatcher,
} from "undici";

import { log } from "./log.js";
import pkg from "./pkg.js";

// Node's global `fetch` (undici) ignores HTTP_PROXY / HTTPS_PROXY / NO_PROXY,
// whereas the axios-based client neonctl used previously honored them. Restore
// that behaviour by installing a proxy-aware global dispatcher — but only when a
// proxy is actually configured, so the default (no-proxy) path stays untouched.
// This covers every `fetch` neonctl makes, including the direct S3 upload.
const PROXY_ENV_VARS = [
	"HTTP_PROXY",
	"http_proxy",
	"HTTPS_PROXY",
	"https_proxy",
	"ALL_PROXY",
	"all_proxy",
];
const proxyConfigured = PROXY_ENV_VARS.some((name) => process.env[name]);
if (proxyConfigured) {
	setGlobalDispatcher(new EnvHttpProxyAgent());
}

/**
 * undici's own limits on how long a response's headers, and then each chunk of its body,
 * may take: 300,000 ms each, measured from the last byte sent or received. A request whose
 * timeout is longer would still be cut off by them, so it goes through
 * {@link longRequestDispatcher} instead.
 */
const UNDICI_DEFAULT_TIMEOUT_MS = 300_000;

/**
 * `dispatcher`, with undici's headers and body timeouts turned off for every request it
 * sends. They are set on each request rather than on the agent because undici reads a
 * request's own values first, and because an agent's options do not always reach the
 * connections it makes: undici 7.28's `ProxyAgent` drops them for a SOCKS proxy.
 */
export function withoutUndiciTimeouts(dispatcher: Dispatcher): Dispatcher {
	return dispatcher.compose(
		(dispatch) => (options, handler) =>
			dispatch(
				{ ...options, headersTimeout: 0, bodyTimeout: 0 },
				handler,
			),
	);
}

let longRequests: Dispatcher | undefined;

/**
 * The dispatcher for a request whose timeout is longer than undici's defaults. It turns
 * those off, so the request's `AbortSignal` is its only deadline. A deploy's upload can
 * be followed by up to 6 minutes of the console's work before it answers, and undici's
 * default would fail it at 5 with `UND_ERR_HEADERS_TIMEOUT`, which the CLI reports as an
 * unreachable API. Proxy-aware when a proxy is configured, like the global dispatcher.
 *
 * Every request the CLI's own clients send with such a timeout gets it: {@link getApiClient}'s,
 * and `@neon/sdk`'s through {@link cliFetch}. `@neon/config` uploads the function archives of
 * `neon deploy` and `neon config apply` with the global `fetch`, so those uploads still wait
 * at most 5 minutes for the console's answer.
 */
function longRequestDispatcher(): Dispatcher {
	longRequests ??= withoutUndiciTimeouts(
		proxyConfigured ? new EnvHttpProxyAgent() : new Agent(),
	);
	return longRequests;
}

export type ApiCallProps = {
	apiKey: string;
	apiHost?: string;
	/** Per-request timeout. Defaults to {@link REQUEST_TIMEOUT_MS}. */
	requestTimeoutMs?: number;
};

export const DEFAULT_API_HOST = "https://console.neon.tech/api/v2";
const REQUEST_TIMEOUT_MS = 60_000;
const USER_AGENT = `neonctl v${pkg.version}`;

/** Mirrors the api-client `ContentType` enum used by the `request()` escape hatch. */
export enum ContentType {
	Json = "application/json",
	FormData = "multipart/form-data",
	UrlEncoded = "application/x-www-form-urlencoded",
	Text = "text/plain",
}

/**
 * The minimal response envelope neonctl relies on. Call sites only ever read
 * `.data`, and the object-storage download helper also reads `.headers`, so
 * those are the only fields we surface.
 */
export type ApiResponse<T> = {
	data: T;
	status: number;
	statusText: string;
	headers: Record<string, string>;
};

/** Result shape of every `@neon/sdk/raw` function in non-throwing mode. */
type RawResult<T> = {
	data?: T;
	error?: unknown;
	response?: Response;
	request?: Request;
};

/**
 * The single error type thrown by the neonctl API layer. It carries the HTTP
 * status and parsed body for a non-2xx response, or a `code` (e.g. `ETIMEDOUT`)
 * for a network/timeout failure. Call sites narrow with {@link isNeonApiError}
 * and read `status` / `data` rather than reaching into an axios-shaped object.
 */
export class NeonApiError extends Error {
	readonly status?: number;
	readonly statusText?: string;
	/** The parsed response body (object for JSON, string for non-JSON). */
	readonly data?: unknown;
	readonly headers?: Record<string, string>;
	/** The request path, for debug logging. */
	readonly requestPath?: string;
	/** A non-HTTP failure code, e.g. `ETIMEDOUT` for a request timeout. */
	readonly code?: string;

	constructor(
		message: string,
		init: {
			status?: number;
			statusText?: string;
			data?: unknown;
			headers?: Record<string, string>;
			requestPath?: string;
			code?: string;
		} = {},
	) {
		super(message);
		this.name = "NeonApiError";
		this.status = init.status;
		this.statusText = init.statusText;
		this.data = init.data;
		this.headers = init.headers;
		this.requestPath = init.requestPath;
		this.code = init.code;
	}
}

/**
 * A 2xx response whose body could not be read or parsed. The request succeeded, so this is
 * reported to Sentry as well as counted as an API error.
 */
export class UnreadableResponseError extends NeonApiError {
	constructor(
		message: string,
		init: ConstructorParameters<typeof NeonApiError>[1],
	) {
		super(message, init);
		this.name = "UnreadableResponseError";
	}
}

/** Narrow an unknown error to a {@link NeonApiError}. */
export function isNeonApiError(err: unknown): err is NeonApiError {
	return err instanceof NeonApiError;
}

export const scopedKeyProject = (err: unknown): string | undefined =>
	isNeonApiError(err) ? raw.scopedKeyProjectId(err.data) : undefined;

export const projectKeyNote = (projectId: string): string =>
	`This API key is limited to project ${projectId}: it cannot create projects, mint API keys, or read any other project.`;

/** Extract a `message` string from a parsed error body, if present. */
export function messageFromBody(body: unknown): string | undefined {
	if (body && typeof body === "object" && "message" in body) {
		const message = body.message;
		if (typeof message === "string") return message;
	}
	if (body && typeof body === "object" && "error" in body) {
		const error = body.error;
		if (typeof error === "string") return error;
		if (error && typeof error === "object" && "message" in error) {
			const message = error.message;
			if (typeof message === "string") return message;
		}
	}
	return undefined;
}

/** Extract a machine-readable `code` string from a parsed error body, if present. */
export function codeFromBody(body: unknown): string | undefined {
	if (body && typeof body === "object" && "code" in body) {
		const code = body.code;
		if (typeof code === "string") return code;
	}
	if (body && typeof body === "object" && "error" in body) {
		const error = body.error;
		if (error && typeof error === "object" && "code" in error) {
			const code = error.code;
			if (typeof code === "string") return code;
		}
	}
	return undefined;
}

/** Actionable billing denials keep their backend code and message. */
export function spendingLimitErrorMessage(
	body: unknown,
	context?: Pick<NeonApiError, "status" | "requestPath">,
): string | undefined {
	const code = codeFromBody(body);
	const message = messageFromBody(body);
	if (code === "SPENDING_LIMIT_EXCEEDED") {
		const detail = message?.trim()
			? message
			: "Organization spending limit reached. See Organization Billing.";
		return `${code}: ${detail}`;
	}
	if (code === "INSUFFICIENT_ORG_PERMISSIONS") {
		return `${code}: ${message ?? "Permission denied."} An Organization Admin must make this change.`;
	}
	if (
		context?.requestPath?.match(
			/\/organizations\/[^/]+\/billing\/spending_limit$/,
		) &&
		context.status === 404 &&
		message === "spending limit enforcement is not available"
	) {
		return `${code ? `${code}: ` : ""}${message} Use \`--suspend-on-limit=false\` with \`neon orgs spending-limit set\` to save a notification-only limit when suspension is unavailable.`;
	}
	return undefined;
}

/**
 * The commands name the project of the failed request: without `--project-id` they would
 * run on the linked project. `branches list` shows `parent_id` only in JSON.
 */
export const rootBranchLimitErrorMessage = (
	body: unknown,
	requestPath: string | undefined,
): string | undefined => {
	if (codeFromBody(body) !== "ROOT_BRANCHES_LIMIT_EXCEEDED") return undefined;
	const projectId =
		requestPath?.match(/\/projects\/([a-z0-9-]+)\//)?.[1] ?? "<project-id>";
	return [
		"This project has reached its plan's limit on root branches, which have no parent. Schema-only branches and restored snapshots count toward it.",
		"To make room, delete a root branch nobody needs (confirm with its owner first), or upgrade the plan. The default branch, protected branches, and branches with children can't be deleted.",
		`  List branches (root branches have no parent_id): neon branches list --project-id ${projectId} --output json`,
		`  Delete one: neon branches delete <branch-id> --project-id ${projectId}`,
		"A normal branch (created without --schema-only) doesn't count toward the limit, but it copies the parent's data.",
		"Limits per plan: https://neon.com/docs/guides/branching-schema-only",
	].join("\n");
};

/**
 * Adapt a WHATWG `ReadableStream` (what `fetch` gives us as `response.body`) to
 * a Node `Readable`, so callers can `pipeline()` the body straight to disk. Done
 * by hand rather than `Readable.fromWeb` to sidestep the DOM-vs-`node:stream/web`
 * `ReadableStream` type friction without an unsafe cast.
 */
function webStreamToNodeReadable(body: ReadableStream<Uint8Array>): Readable {
	const reader = body.getReader();
	return new Readable({
		async read() {
			try {
				const { done, value } = await reader.read();
				this.push(done ? null : Buffer.from(value));
			} catch (err) {
				this.destroy(
					err instanceof Error ? err : new Error(String(err)),
				);
			}
		},
	});
}

function headersToObject(headers: Headers): Record<string, string> {
	const out: Record<string, string> = {};
	headers.forEach((value, key) => {
		out[key] = value;
	});
	return out;
}

/**
 * Raised by {@link makeTimedFetch} when the CLI's own request timeout fires. Owning the
 * type is what makes the timeout recognisable further up: `@neon/sdk` reports every
 * transport failure as a `NeonNetworkError`, so matching on names or codes cannot tell a
 * timeout from a reset connection.
 */
class RequestTimeoutError extends Error {
	/**
	 * What `fetch` actually threw. Not passed as an `Error` `cause`, because this package
	 * compiles against a lib without `ErrorOptions`.
	 */
	readonly reason?: unknown;

	constructor(timeoutMs: number, reason?: unknown) {
		super(`Request timed out after ${timeoutMs}ms`);
		this.name = "RequestTimeoutError";
		this.reason = reason;
	}
}

/**
 * Whether a failure was a request timeout rather than a connectivity problem.
 *
 * Walks the `cause` chain, because the SDK wraps whatever `fetch` threw. Before this, the
 * check only looked at the top-level error's `name` — which is `NeonNetworkError` on every
 * SDK path — so a timeout fell through to the connectivity branch and the user was told to
 * check an internet connection that was working.
 */
function isAbortError(err: unknown): boolean {
	let current: unknown = err;
	for (let depth = 0; depth < 6 && current != null; depth++) {
		if (current instanceof RequestTimeoutError) return true;
		if (
			current instanceof Error &&
			(current.name === "AbortError" || current.name === "TimeoutError")
		) {
			return true;
		}
		// `@neon/sdk` classifies its own deadlines and cancellations by kind; the CLI
		// does not set them today, but reading them keeps this correct if it ever does.
		const kind = (current as { kind?: unknown }).kind;
		if (kind === "timeout" || kind === "aborted") return true;
		current = (current as { cause?: unknown }).cause;
	}
	return false;
}

/**
 * Walk an error's `cause` chain to find the underlying socket/DNS `code` (e.g.
 * `ECONNREFUSED`, `ENOTFOUND`) — `fetch` surfaces these as the `cause` of a bare
 * `TypeError: fetch failed`. Preserving the code lets `isNetworkError` classify
 * the resulting {@link NeonApiError} as a connectivity failure.
 */
function readSocketCode(err: unknown): string | undefined {
	let current: unknown = err;
	for (let depth = 0; depth < 6 && current != null; depth++) {
		if (typeof current === "object" && "code" in current) {
			const code = (current as { code?: unknown }).code;
			if (typeof code === "string") return code;
		}
		current = (current as { cause?: unknown }).cause;
	}
	return undefined;
}

/**
 * The wrapped `@neon/sdk/raw` layer surfaces a typed `NeonError` on `.error`, whose `.body`
 * holds the original parsed API error body. Unwrap it so {@link httpError} sees the body
 * (message/code) rather than the SDK wrapper object.
 */
function rawErrorBody(error: unknown): unknown {
	if (error && typeof error === "object" && "body" in error) {
		return error.body;
	}
	return error;
}

/** Build a {@link NeonApiError} from a non-2xx `Response` and its parsed body. */
function httpError(response: Response, body: unknown): NeonApiError {
	let requestPath: string | undefined;
	try {
		requestPath = new URL(response.url).pathname;
	} catch {
		// response.url may be empty in some runtimes; the path is best-effort.
	}
	return new NeonApiError(
		messageFromBody(body) ??
			`Request failed with status code ${response.status}`,
		{
			status: response.status,
			statusText: response.statusText,
			data: body,
			headers: headersToObject(response.headers),
			requestPath,
		},
	);
}

/**
 * The cause's message is left out: `JSON.parse` quotes the input, and the body can carry a
 * password or token that would reach stderr and analytics.
 */
export function unreadableBodyError(
	response: Response,
	cause: unknown,
): UnreadableResponseError {
	const base = httpError(response, undefined);
	const reason =
		cause instanceof SyntaxError
			? "the body is not valid JSON"
			: "the body could not be read";
	return new UnreadableResponseError(
		`Could not read the Neon API response (${response.status} ${response.statusText}) to ${base.requestPath ?? "the request"}: ${reason}`,
		{
			status: base.status,
			statusText: base.statusText,
			headers: base.headers,
			requestPath: base.requestPath,
		},
	);
}

/**
 * Encode one segment of a path built outside the SDK. `encodeURIComponent` leaves `.` and
 * `..` intact, and URL parsing then resolves them as dot segments, so the request would go to
 * a different route.
 */
export function pathSegment(name: string, value: string): string {
	if (value === "." || value === "..") {
		throw new Error(`Path parameter ${name} cannot be "${value}".`);
	}
	return encodeURIComponent(value);
}

/**
 * Translate a thrown `fetch` failure into a {@link NeonApiError}. A request
 * timeout uses `ECONNABORTED` (matching the old axios behaviour, and excluded
 * from `isNetworkError`'s connectivity codes so it's still reported as a
 * timeout). A connection failure keeps its real socket code (e.g.
 * `ECONNREFUSED`) so `isNetworkError` recognises it as a connectivity problem.
 */
function networkError(err: unknown): NeonApiError {
	if (isAbortError(err)) {
		return new NeonApiError("Request timed out", { code: "ECONNABORTED" });
	}
	return new NeonApiError(err instanceof Error ? err.message : String(err), {
		code: readSocketCode(err) ?? "ENETWORK",
	});
}

/**
 * `fetch` with neonctl's request timeout applied (preserving any caller signal)
 * and lightweight debug logging of the request line + response status — the
 * fetch-native replacement for the old `axios-debug-log` wiring.
 */
/**
 * The largest delay a timer can represent. Above it Node warns
 * (`TimeoutOverflowWarning`) and fires after 1ms instead.
 */
const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * Reject a timeout `AbortSignal.timeout` would refuse or silently mistreat.
 *
 * Without this the bad value surfaces as the very failure this classification exists to
 * prevent: `-1`, `NaN`, `Infinity`, fractions and anything above `4294967295` throw
 * `ERR_OUT_OF_RANGE` from inside the fetch wrapper, which is then wrapped as a
 * `NeonNetworkError` and reported as a broken internet connection.
 *
 * `0`, and the band from {@link MAX_TIMER_MS} + 1 up to `4294967295`, are worse still:
 * both are accepted, and both make every request time out immediately — `0` by asking for
 * it, the band because a timer above the signed 32-bit ceiling collapses to 1ms.
 */
function validateRequestTimeout(ms: number): number {
	if (!Number.isInteger(ms) || ms < 1 || ms > MAX_TIMER_MS) {
		throw new Error(
			`requestTimeoutMs must be a whole number of milliseconds between 1 and ${MAX_TIMER_MS}; received ${ms}.`,
		);
	}
	return ms;
}

const makeTimedFetch =
	(requestTimeoutMs: number): typeof fetch =>
	async (input, init) => {
		const timeout = AbortSignal.timeout(requestTimeoutMs);
		// The SDK passes a `Request` carrying the caller's signal and no `init`.
		const callerSignal =
			init?.signal ??
			(input instanceof Request ? input.signal : undefined);
		const signal = callerSignal
			? AbortSignal.any([callerSignal, timeout])
			: timeout;
		const method =
			init?.method ?? (input instanceof Request ? input.method : "GET");
		const url = input instanceof Request ? input.url : String(input);
		log.debug("%s %s", method.toUpperCase(), url);
		const dispatcher =
			requestTimeoutMs > UNDICI_DEFAULT_TIMEOUT_MS
				? { dispatcher: longRequestDispatcher() }
				: {};
		try {
			const response = await fetch(input, {
				...init,
				signal,
				...dispatcher,
			} as RequestInit);
			log.debug("%d %s", response.status, response.statusText);
			return response;
		} catch (err) {
			// Our own timeout fired, and we are the only code that knows that: by the
			// time this reaches `networkError` the SDK has wrapped it as a
			// `NeonNetworkError`, and neither its name nor its `cause` chain carries a
			// string code to recognise. Raise something we own instead of leaving the
			// classification to guess.
			if (timeout.aborted && !callerSignal?.aborted) {
				throw new RequestTimeoutError(requestTimeoutMs, err);
			}
			throw err;
		}
	};

const RETRY_COUNT = 5;
const RETRY_DELAY = 3000;

/**
 * Retry a call while the API answers 423 (Locked) — Neon's "a prior mutation on
 * this resource is still in flight" signal.
 */
export const retryOnLock = async <T>(fn: () => Promise<T>): Promise<T> => {
	let attempt = 0;
	let errOut: unknown;
	while (attempt < RETRY_COUNT) {
		try {
			return await fn();
		} catch (err) {
			errOut = err;
			if (isNeonApiError(err) && err.status === 423) {
				attempt++;
				log.info(
					`Resource is locked. Waiting ${RETRY_DELAY}ms before retrying...`,
				);
				await new Promise((resolve) =>
					setTimeout(resolve, RETRY_DELAY),
				);
			} else {
				throw err;
			}
		}
	}
	throw errOut;
};

const REJECTED_TOKEN_DELAY_MS = 1000;

/**
 * Send again, once, when the API answers 401 to an OAuth token: it can reject a valid one
 * for a moment, and did not act on the request. A 401 to a Neon API key (`napi_…`) means
 * the key is wrong or revoked. The same rule as `createNeonClient`'s in `@neon/sdk`, so
 * keep it out of {@link cliFetch}, which that client sends through.
 */
async function resendRejectedToken<
	T extends { response?: Response; request?: Request },
>(authorization: string | null, send: () => Promise<T>): Promise<T> {
	const first = await send();
	if (
		first.response?.status !== 401 ||
		!/^Bearer (?!napi_)/.test(authorization ?? "")
	) {
		return first;
	}
	log.debug("The Neon API rejected the token; sending the request again");
	if (!first.response.bodyUsed) await first.response.body?.cancel();
	await delay(REJECTED_TOKEN_DELAY_MS, undefined, {
		signal: first.request?.signal,
	});
	return send();
}

function buildUrl(
	apiHost: string,
	path: string,
	query?: Record<string, QueryValue>,
): string {
	const url = new URL(
		`${apiHost.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`,
	);
	if (query) {
		for (const [key, value] of Object.entries(query)) {
			if (value === undefined || value === null) continue;
			url.searchParams.set(key, String(value));
		}
	}
	return url.toString();
}

async function readJsonBody(response: Response): Promise<unknown> {
	const text = await response.text();
	if (text.trim() === "") return undefined;
	try {
		return JSON.parse(text);
	} catch {
		// Match axios' `responseType: 'json'` behaviour: a body that isn't valid
		// JSON is surfaced as the raw string rather than coerced into an object, so
		// callers' `body?.message` checks correctly see "no structured message".
		return text;
	}
}

/** A single query-string parameter value (serialized via `String()`). */
type QueryValue = string | number | boolean | null | undefined;

/** Parameters accepted by the low-level `request()` escape hatch. */
export type RequestParams = {
	path: string;
	method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
	query?: Record<string, QueryValue>;
	body?: unknown;
	type?: ContentType;
	format?: "json" | "stream";
	secure?: boolean;
	/**
	 * Extra request headers, merged on top of the defaults (`User-Agent`,
	 * `Authorization`, and `Content-Type`). Later keys win, so callers can
	 * override any default when they need to.
	 */
	headers?: Record<string, string>;
	/**
	 * This request's timeout, in place of the client's `requestTimeoutMs`. For a request
	 * whose body alone can take longer than the client's timeout to send.
	 */
	timeoutMs?: number;
};

/** The fetch {@link getApiClient} sends requests with, for clients built outside it. */
export const cliFetch = (
	requestTimeoutMs = REQUEST_TIMEOUT_MS,
): typeof fetch => {
	const fetchWithTimeout = makeTimedFetch(
		validateRequestTimeout(requestTimeoutMs),
	);
	return (input, init) => {
		const request = new Request(input, init);
		request.headers.set("User-Agent", USER_AGENT);
		return fetchWithTimeout(request);
	};
};

export { httpError, isAbortError, networkError, RETRY_COUNT };

export const getApiClient = ({
	apiKey,
	apiHost,
	requestTimeoutMs = REQUEST_TIMEOUT_MS,
}: ApiCallProps) => {
	const baseUrl = apiHost ?? DEFAULT_API_HOST;
	// Shared by the generated client and the low-level `request()` escape hatch, so both
	// paths get the same timeout and the same timeout classification.
	const fetchWithTimeout = makeTimedFetch(
		validateRequestTimeout(requestTimeoutMs),
	);
	const client: Client = createClient(
		createConfig({
			auth: () => apiKey,
			baseUrl,
			fetch: fetchWithTimeout,
			headers: { "User-Agent": USER_AGENT },
		}),
	);

	/** Await a raw call, unwrap to a `{ data, status, headers }` envelope, or throw {@link NeonApiError}. */
	async function call<T>(
		run: () => Promise<RawResult<T>>,
	): Promise<ApiResponse<T>> {
		let result: RawResult<T>;
		try {
			result = await resendRejectedToken(`Bearer ${apiKey}`, run);
		} catch (err) {
			throw networkError(err);
		}
		// The SDK rejected the input before sending, or a 2xx HTML page; its message is the
		// one to show.
		if (
			result.error instanceof Error &&
			"kind" in result.error &&
			result.error.kind === "client"
		) {
			throw result.error;
		}
		const response = result.response;
		if (!response) {
			throw networkError(
				result.error ?? new Error("No response from Neon API"),
			);
		}
		if (!response.ok) {
			throw httpError(
				response,
				rawErrorBody(result.error) ?? result.data,
			);
		}
		// The generated client reports a 2xx body it could not read or parse here, next to
		// an `ok` response and no `data`.
		if (result.error !== undefined && result.error !== null) {
			throw unreadableBodyError(response, rawErrorBody(result.error));
		}
		return {
			data: result.data as T,
			status: response.status,
			statusText: response.statusText,
			headers: headersToObject(response.headers),
		};
	}

	/**
	 * Low-level request used by the object-storage and functions helpers for
	 * endpoints not (yet) modeled as typed SDK functions. Mirrors the api-client
	 * `HttpClient.request()`: `format: 'json'` parses the body, `format: 'stream'`
	 * returns a Node `Readable`, and `type: ContentType.FormData` sends multipart.
	 */
	async function request<T = unknown>(
		params: RequestParams,
	): Promise<ApiResponse<T>> {
		const url = buildUrl(baseUrl, params.path, params.query);
		const headers: Record<string, string> = { "User-Agent": USER_AGENT };
		if (params.secure !== false) {
			headers.Authorization = `Bearer ${apiKey}`;
		}

		let payload: BodyInit | undefined;
		if (
			params.body instanceof FormData ||
			params.type === ContentType.FormData
		) {
			payload = params.body as BodyInit;
		} else if (params.body !== undefined) {
			headers["Content-Type"] = ContentType.Json;
			payload = JSON.stringify(params.body);
		}

		// Caller-supplied headers win over the defaults set above.
		if (params.headers) {
			for (const [key, value] of Object.entries(params.headers)) {
				headers[key] = value;
			}
		}

		const send =
			params.timeoutMs === undefined
				? fetchWithTimeout
				: makeTimedFetch(validateRequestTimeout(params.timeoutMs));
		let response: Response;
		try {
			({ response } = await resendRejectedToken(
				new Headers(headers).get("Authorization"),
				async () => ({
					response: await send(url, {
						method: params.method,
						headers,
						...(payload !== undefined ? { body: payload } : {}),
					}),
				}),
			));
		} catch (err) {
			throw networkError(err);
		}

		if (!response.ok) {
			// For a streamed download the error body arrives as a stream too; hand it
			// back as a Node `Readable` so the caller can drain it for a message.
			const errorBody =
				params.format === "stream" && response.body
					? webStreamToNodeReadable(response.body)
					: await readJsonBody(response);
			throw httpError(response, errorBody);
		}

		let data: unknown;
		if (params.format === "stream") {
			data = response.body
				? webStreamToNodeReadable(response.body)
				: undefined;
		} else {
			data = await readJsonBody(response);
		}
		return {
			data: data as T,
			status: response.status,
			statusText: response.statusText,
			headers: headersToObject(response.headers),
		};
	}

	return {
		request,

		// ─── Account / user ──────────────────────────────────────────────────
		getCurrentUserInfo: (options: { signal?: AbortSignal } = {}) =>
			call(() =>
				raw.getCurrentUserInfo({ client, signal: options.signal }),
			),
		getCurrentUserOrganizations: () =>
			call(() => raw.getCurrentUserOrganizations({ client })),
		getAuthDetails: (options: { signal?: AbortSignal } = {}) =>
			call(() => raw.getAuthDetails({ client, signal: options.signal })),
		getActiveRegions: (query: { org_id: string }) =>
			call(() => raw.getActiveRegions({ client, query })),

		// ─── API keys ────────────────────────────────────────────────────────
		// Account keys reach everything the account can. Org keys can additionally be
		// narrowed to a single project via `project_id`, which is the only way to mint a
		// least-privilege credential — so the org endpoints are not merely the org
		// equivalent of the account ones.
		listApiKeys: () => call(() => raw.listApiKeys({ client })),
		createApiKey: (body: raw.CreateApiKeyData["body"]) =>
			call(() => raw.createApiKey({ client, body })),
		revokeApiKey: (keyId: number) =>
			call(() => raw.revokeApiKey({ client, path: { key_id: keyId } })),
		listOrgApiKeys: (orgId: string) =>
			call(() => raw.listOrgApiKeys({ client, path: { org_id: orgId } })),
		createOrgApiKey: (
			orgId: string,
			body: raw.CreateOrgApiKeyData["body"],
		) =>
			call(() =>
				raw.createOrgApiKey({ client, path: { org_id: orgId }, body }),
			),
		revokeOrgApiKey: (orgId: string, keyId: number) =>
			call(() =>
				raw.revokeOrgApiKey({
					client,
					path: { org_id: orgId, key_id: keyId },
				}),
			),

		// ─── Projects ────────────────────────────────────────────────────────
		listProjects: (
			query: NonNullable<raw.ListProjectsData["query"]> = {},
		) => call(() => raw.listProjects({ client, query })),
		listSharedProjects: (
			query: NonNullable<raw.ListProjectsData["query"]> = {},
			options: { signal?: AbortSignal } = {},
		) =>
			call(() =>
				raw.listSharedProjects({
					client,
					signal: options.signal,
					query: {
						...(query.cursor !== undefined
							? { cursor: query.cursor }
							: {}),
						...(query.limit !== undefined
							? { limit: query.limit }
							: {}),
						...(query.search !== undefined
							? { search: query.search }
							: {}),
					},
				}),
			),
		getProject: (projectId: string) =>
			call(() =>
				raw.getProject({ client, path: { project_id: projectId } }),
			),
		createProject: (data: NonNullable<raw.CreateProjectData["body"]>) =>
			call(() => raw.createProject({ client, body: data })),
		updateProject: (
			projectId: string,
			data: NonNullable<raw.UpdateProjectData["body"]>,
		) =>
			call(() =>
				raw.updateProject({
					client,
					path: { project_id: projectId },
					body: data,
				}),
			),
		deleteProject: (projectId: string) =>
			call(() =>
				raw.deleteProject({ client, path: { project_id: projectId } }),
			),
		recoverProject: (projectId: string) =>
			call(() =>
				raw.recoverProject({ client, path: { project_id: projectId } }),
			),
		listProjectOperations: ({
			projectId,
			...query
		}: { projectId: string } & NonNullable<
			raw.ListProjectOperationsData["query"]
		>) =>
			call(() =>
				raw.listProjectOperations({
					client,
					path: { project_id: projectId },
					query,
				}),
			),
		getProjectOperation: (projectId: string, operationId: string) =>
			call(() =>
				raw.getProjectOperation({
					client,
					path: { project_id: projectId, operation_id: operationId },
				}),
			),

		// ─── Branches ────────────────────────────────────────────────────────
		listProjectBranches: ({
			projectId,
			...query
		}: { projectId: string } & NonNullable<
			raw.ListProjectBranchesData["query"]
		>) =>
			call(() =>
				raw.listProjectBranches({
					client,
					path: { project_id: projectId },
					query,
				}),
			),
		createProjectBranch: (
			projectId: string,
			data?: raw.CreateProjectBranchData["body"],
		) =>
			call(() =>
				raw.createProjectBranch({
					client,
					path: { project_id: projectId },
					...(data !== undefined ? { body: data } : {}),
				}),
			),
		getProjectBranch: (projectId: string, branchId: string) =>
			call(() =>
				raw.getProjectBranch({
					client,
					path: { project_id: projectId, branch_id: branchId },
				}),
			),
		updateProjectBranch: (
			projectId: string,
			branchId: string,
			data: NonNullable<raw.UpdateProjectBranchData["body"]>,
		) =>
			call(() =>
				raw.updateProjectBranch({
					client,
					path: { project_id: projectId, branch_id: branchId },
					body: data,
				}),
			),
		deleteProjectBranch: (projectId: string, branchId: string) =>
			call(() =>
				raw.deleteProjectBranch({
					client,
					path: { project_id: projectId, branch_id: branchId },
				}),
			),
		restoreProjectBranch: (
			projectId: string,
			branchId: string,
			data: NonNullable<raw.RestoreProjectBranchData["body"]>,
		) =>
			call(() =>
				raw.restoreProjectBranch({
					client,
					path: { project_id: projectId, branch_id: branchId },
					body: data,
				}),
			),
		setDefaultProjectBranch: (projectId: string, branchId: string) =>
			call(() =>
				raw.setDefaultProjectBranch({
					client,
					path: { project_id: projectId, branch_id: branchId },
				}),
			),
		getProjectBranchSchema: ({
			projectId,
			branchId,
			...query
		}: { projectId: string; branchId: string } & NonNullable<
			raw.GetProjectBranchSchemaData["query"]
		>) =>
			call(() =>
				raw.getProjectBranchSchema({
					client,
					path: { project_id: projectId, branch_id: branchId },
					query,
				}),
			),
		listProjectBranchEndpoints: (projectId: string, branchId: string) =>
			call(() =>
				raw.listProjectBranchEndpoints({
					client,
					path: { project_id: projectId, branch_id: branchId },
				}),
			),
		createProjectEndpoint: (
			projectId: string,
			data: NonNullable<raw.CreateProjectEndpointData["body"]>,
		) =>
			call(() =>
				raw.createProjectEndpoint({
					client,
					path: { project_id: projectId },
					body: data,
				}),
			),

		// ─── Snapshots ───────────────────────────────────────────────────────
		listSnapshots: (projectId: string) =>
			call(() =>
				raw.listSnapshots({
					client,
					path: { project_id: projectId },
				}),
			),
		createSnapshot: (
			projectId: string,
			branchId: string,
			query?: NonNullable<raw.CreateSnapshotData["query"]>,
		) =>
			call(() =>
				raw.createSnapshot({
					client,
					path: { project_id: projectId, branch_id: branchId },
					...(query !== undefined ? { query } : {}),
				}),
			),
		updateSnapshot: (
			projectId: string,
			snapshotId: string,
			data: NonNullable<raw.UpdateSnapshotData["body"]>,
		) =>
			call(() =>
				raw.updateSnapshot({
					client,
					path: { project_id: projectId, snapshot_id: snapshotId },
					body: data,
				}),
			),
		deleteSnapshot: (projectId: string, snapshotId: string) =>
			call(() =>
				raw.deleteSnapshot({
					client,
					path: { project_id: projectId, snapshot_id: snapshotId },
				}),
			),
		restoreSnapshot: (
			projectId: string,
			snapshotId: string,
			data?: raw.RestoreSnapshotData["body"],
		) =>
			call(() =>
				raw.restoreSnapshot({
					client,
					path: { project_id: projectId, snapshot_id: snapshotId },
					...(data !== undefined ? { body: data } : {}),
				}),
			),
		finalizeRestoreBranch: (
			projectId: string,
			branchId: string,
			data?: raw.FinalizeRestoreBranchData["body"],
		) =>
			call(() =>
				raw.finalizeRestoreBranch({
					client,
					path: { project_id: projectId, branch_id: branchId },
					...(data !== undefined ? { body: data } : {}),
				}),
			),
		getSnapshotSchedule: (projectId: string, branchId: string) =>
			call(() =>
				raw.getSnapshotSchedule({
					client,
					path: { project_id: projectId, branch_id: branchId },
				}),
			),
		setSnapshotSchedule: (
			projectId: string,
			branchId: string,
			data: NonNullable<raw.SetSnapshotScheduleData["body"]>,
		) =>
			call(() =>
				raw.setSnapshotSchedule({
					client,
					path: { project_id: projectId, branch_id: branchId },
					body: data,
				}),
			),

		// ─── Databases ───────────────────────────────────────────────────────
		listProjectBranchDatabases: (projectId: string, branchId: string) =>
			call(() =>
				raw.listProjectBranchDatabases({
					client,
					path: { project_id: projectId, branch_id: branchId },
				}),
			),
		createProjectBranchDatabase: (
			projectId: string,
			branchId: string,
			data: NonNullable<raw.CreateProjectBranchDatabaseData["body"]>,
		) =>
			call(() =>
				raw.createProjectBranchDatabase({
					client,
					path: { project_id: projectId, branch_id: branchId },
					body: data,
				}),
			),
		deleteProjectBranchDatabase: (
			projectId: string,
			branchId: string,
			databaseName: string,
		) =>
			call(() =>
				raw.deleteProjectBranchDatabase({
					client,
					path: {
						project_id: projectId,
						branch_id: branchId,
						database_name: databaseName,
					},
				}),
			),

		// ─── Roles ───────────────────────────────────────────────────────────
		listProjectBranchRoles: (projectId: string, branchId: string) =>
			call(() =>
				raw.listProjectBranchRoles({
					client,
					path: { project_id: projectId, branch_id: branchId },
				}),
			),
		createProjectBranchRole: (
			projectId: string,
			branchId: string,
			data: NonNullable<raw.CreateProjectBranchRoleData["body"]>,
		) =>
			call(() =>
				raw.createProjectBranchRole({
					client,
					path: { project_id: projectId, branch_id: branchId },
					body: data,
				}),
			),
		deleteProjectBranchRole: (
			projectId: string,
			branchId: string,
			roleName: string,
		) =>
			call(() =>
				raw.deleteProjectBranchRole({
					client,
					path: {
						project_id: projectId,
						branch_id: branchId,
						role_name: roleName,
					},
				}),
			),
		getProjectBranchRolePassword: (
			projectId: string,
			branchId: string,
			roleName: string,
		) =>
			call(() =>
				raw.getProjectBranchRolePassword({
					client,
					path: {
						project_id: projectId,
						branch_id: branchId,
						role_name: roleName,
					},
				}),
			),

		// ─── Logs ────────────────────────────────────────────────────────────
		queryProjectBranchLogs: (
			projectId: string,
			branchId: string,
			data: NonNullable<raw.QueryProjectBranchLogsData["body"]>,
		) =>
			call(() =>
				raw.queryProjectBranchLogs({
					client,
					path: { project_id: projectId, branch_id: branchId },
					body: data,
				}),
			),
		listProjectBranchLogFields: (projectId: string, branchId: string) =>
			call(() =>
				raw.listProjectBranchLogFields({
					client,
					path: { project_id: projectId, branch_id: branchId },
				}),
			),
		listProjectBranchLogFieldValues: ({
			projectId,
			branchId,
			fieldName,
			...query
		}: {
			projectId: string;
			branchId: string;
			fieldName: string;
		} & NonNullable<raw.ListProjectBranchLogFieldValuesData["query"]>) =>
			call(() =>
				raw.listProjectBranchLogFieldValues({
					client,
					path: {
						project_id: projectId,
						branch_id: branchId,
						field_name: fieldName,
					},
					query,
				}),
			),

		// ─── Data API ────────────────────────────────────────────────────────
		createProjectBranchDataApi: (
			projectId: string,
			branchId: string,
			databaseName: string,
			data: NonNullable<raw.CreateProjectBranchDataApiData["body"]>,
		) =>
			call(() =>
				raw.createProjectBranchDataApi({
					client,
					path: {
						project_id: projectId,
						branch_id: branchId,
						database_name: databaseName,
					},
					body: data,
				}),
			),
		updateProjectBranchDataApi: (
			projectId: string,
			branchId: string,
			databaseName: string,
			data: NonNullable<raw.UpdateProjectBranchDataApiData["body"]>,
		) =>
			call(() =>
				raw.updateProjectBranchDataApi({
					client,
					path: {
						project_id: projectId,
						branch_id: branchId,
						database_name: databaseName,
					},
					body: data,
				}),
			),
		deleteProjectBranchDataApi: (
			projectId: string,
			branchId: string,
			databaseName: string,
		) =>
			call(() =>
				raw.deleteProjectBranchDataApi({
					client,
					path: {
						project_id: projectId,
						branch_id: branchId,
						database_name: databaseName,
					},
				}),
			),
		getProjectBranchDataApi: (
			projectId: string,
			branchId: string,
			databaseName: string,
		) =>
			call(() =>
				raw.getProjectBranchDataApi({
					client,
					path: {
						project_id: projectId,
						branch_id: branchId,
						database_name: databaseName,
					},
				}),
			),

		// ─── Realtime ───────────────────────────────────────────────
		getProjectBranchRealtime: (projectId: string, branchId: string) =>
			call(() =>
				raw.getProjectBranchRealtime({
					client,
					path: { project_id: projectId, branch_id: branchId },
				}),
			),
		enableProjectBranchRealtime: (
			projectId: string,
			branchId: string,
			data: NonNullable<raw.EnableProjectBranchRealtimeData["body"]>,
		) =>
			call(() =>
				raw.enableProjectBranchRealtime({
					client,
					path: { project_id: projectId, branch_id: branchId },
					body: data,
				}),
			),
		disableProjectBranchRealtime: (projectId: string, branchId: string) =>
			call(() =>
				raw.disableProjectBranchRealtime({
					client,
					path: { project_id: projectId, branch_id: branchId },
				}),
			),
		rotateProjectBranchRealtimeSecret: (
			projectId: string,
			branchId: string,
		) =>
			call(() =>
				raw.rotateProjectBranchRealtimeSecret({
					client,
					path: { project_id: projectId, branch_id: branchId },
				}),
			),

		// ─── VPC endpoints (project + organization) ─────────────────────────
		listProjectVpcEndpoints: (projectId: string) =>
			call(() =>
				raw.listProjectVpcEndpoints({
					client,
					path: { project_id: projectId },
				}),
			),
		assignProjectVpcEndpoint: (
			projectId: string,
			vpcEndpointId: string,
			data: NonNullable<raw.AssignProjectVpcEndpointData["body"]>,
		) =>
			call(() =>
				raw.assignProjectVpcEndpoint({
					client,
					path: {
						project_id: projectId,
						vpc_endpoint_id: vpcEndpointId,
					},
					body: data,
				}),
			),
		deleteProjectVpcEndpoint: (projectId: string, vpcEndpointId: string) =>
			call(() =>
				raw.deleteProjectVpcEndpoint({
					client,
					path: {
						project_id: projectId,
						vpc_endpoint_id: vpcEndpointId,
					},
				}),
			),
		listOrganizationVpcEndpoints: (orgId: string, regionId: string) =>
			call(() =>
				raw.listOrganizationVpcEndpoints({
					client,
					path: { org_id: orgId, region_id: regionId },
				}),
			),
		getOrganizationVpcEndpointDetails: (
			orgId: string,
			regionId: string,
			vpcEndpointId: string,
		) =>
			call(() =>
				raw.getOrganizationVpcEndpointDetails({
					client,
					path: {
						org_id: orgId,
						region_id: regionId,
						vpc_endpoint_id: vpcEndpointId,
					},
				}),
			),
		assignOrganizationVpcEndpoint: (
			orgId: string,
			regionId: string,
			vpcEndpointId: string,
			data: NonNullable<raw.AssignOrganizationVpcEndpointData["body"]>,
		) =>
			call(() =>
				raw.assignOrganizationVpcEndpoint({
					client,
					path: {
						org_id: orgId,
						region_id: regionId,
						vpc_endpoint_id: vpcEndpointId,
					},
					body: data,
				}),
			),
		deleteOrganizationVpcEndpoint: (
			orgId: string,
			regionId: string,
			vpcEndpointId: string,
		) =>
			call(() =>
				raw.deleteOrganizationVpcEndpoint({
					client,
					path: {
						org_id: orgId,
						region_id: regionId,
						vpc_endpoint_id: vpcEndpointId,
					},
				}),
			),

		// ─── Neon Auth ───────────────────────────────────────────────────────
		getNeonAuth: (projectId: string, branchId: string) =>
			call(() =>
				raw.getNeonAuth({
					client,
					path: { project_id: projectId, branch_id: branchId },
				}),
			),
		createNeonAuth: (
			projectId: string,
			branchId: string,
			data: NonNullable<raw.CreateNeonAuthData["body"]>,
		) =>
			call(() =>
				raw.createNeonAuth({
					client,
					path: { project_id: projectId, branch_id: branchId },
					body: data,
				}),
			),
		disableNeonAuth: (
			projectId: string,
			branchId: string,
			data: NonNullable<raw.DisableNeonAuthData["body"]>,
		) =>
			call(() =>
				raw.disableNeonAuth({
					client,
					path: { project_id: projectId, branch_id: branchId },
					body: data,
				}),
			),
		listBranchNeonAuthOauthProviders: (
			projectId: string,
			branchId: string,
		) =>
			call(() =>
				raw.listBranchNeonAuthOauthProviders({
					client,
					path: { project_id: projectId, branch_id: branchId },
				}),
			),
		addBranchNeonAuthOauthProvider: (
			projectId: string,
			branchId: string,
			data: NonNullable<raw.AddBranchNeonAuthOauthProviderData["body"]>,
		) =>
			call(() =>
				raw.addBranchNeonAuthOauthProvider({
					client,
					path: { project_id: projectId, branch_id: branchId },
					body: data,
				}),
			),
		updateBranchNeonAuthOauthProvider: (
			projectId: string,
			branchId: string,
			oauthProviderId: raw.NeonAuthOauthProviderId,
			data: NonNullable<
				raw.UpdateBranchNeonAuthOauthProviderData["body"]
			>,
		) =>
			call(() =>
				raw.updateBranchNeonAuthOauthProvider({
					client,
					path: {
						project_id: projectId,
						branch_id: branchId,
						oauth_provider_id: oauthProviderId,
					},
					body: data,
				}),
			),
		deleteBranchNeonAuthOauthProvider: (
			projectId: string,
			branchId: string,
			oauthProviderId: raw.NeonAuthOauthProviderId,
		) =>
			call(() =>
				raw.deleteBranchNeonAuthOauthProvider({
					client,
					path: {
						project_id: projectId,
						branch_id: branchId,
						oauth_provider_id: oauthProviderId,
					},
				}),
			),
		listBranchNeonAuthTrustedDomains: (
			projectId: string,
			branchId: string,
		) =>
			call(() =>
				raw.listBranchNeonAuthTrustedDomains({
					client,
					path: { project_id: projectId, branch_id: branchId },
				}),
			),
		addBranchNeonAuthTrustedDomain: (
			projectId: string,
			branchId: string,
			data: NonNullable<raw.AddBranchNeonAuthTrustedDomainData["body"]>,
		) =>
			call(() =>
				raw.addBranchNeonAuthTrustedDomain({
					client,
					path: { project_id: projectId, branch_id: branchId },
					body: data,
				}),
			),
		deleteBranchNeonAuthTrustedDomain: (
			projectId: string,
			branchId: string,
			data: NonNullable<
				raw.DeleteBranchNeonAuthTrustedDomainData["body"]
			>,
		) =>
			call(() =>
				raw.deleteBranchNeonAuthTrustedDomain({
					client,
					path: { project_id: projectId, branch_id: branchId },
					body: data,
				}),
			),
		getNeonAuthOAuthProviderPlugin: (projectId: string, branchId: string) =>
			call(() =>
				raw.getNeonAuthOAuthProviderPlugin({
					client,
					path: { project_id: projectId, branch_id: branchId },
				}),
			),
		updateNeonAuthOAuthProviderPlugin: (
			projectId: string,
			branchId: string,
			data: NonNullable<
				raw.UpdateNeonAuthOAuthProviderPluginData["body"]
			>,
		) =>
			call(() =>
				raw.updateNeonAuthOAuthProviderPlugin({
					client,
					path: { project_id: projectId, branch_id: branchId },
					body: data,
				}),
			),
		listNeonAuthOAuthClients: (projectId: string, branchId: string) =>
			call(() =>
				raw.listNeonAuthOAuthClients({
					client,
					path: { project_id: projectId, branch_id: branchId },
				}),
			),
		createNeonAuthOAuthClient: (
			projectId: string,
			branchId: string,
			data: NonNullable<raw.CreateNeonAuthOAuthClientData["body"]>,
		) =>
			call(() =>
				raw.createNeonAuthOAuthClient({
					client,
					path: { project_id: projectId, branch_id: branchId },
					body: data,
				}),
			),
		getNeonAuthOAuthClient: (
			projectId: string,
			branchId: string,
			clientId: string,
		) =>
			call(() =>
				raw.getNeonAuthOAuthClient({
					client,
					path: {
						project_id: projectId,
						branch_id: branchId,
						client_id: clientId,
					},
				}),
			),
		updateNeonAuthOAuthClient: (
			projectId: string,
			branchId: string,
			clientId: string,
			data: NonNullable<raw.UpdateNeonAuthOAuthClientData["body"]>,
		) =>
			call(() =>
				raw.updateNeonAuthOAuthClient({
					client,
					path: {
						project_id: projectId,
						branch_id: branchId,
						client_id: clientId,
					},
					body: data,
				}),
			),
		deleteNeonAuthOAuthClient: (
			projectId: string,
			branchId: string,
			clientId: string,
		) =>
			call(() =>
				raw.deleteNeonAuthOAuthClient({
					client,
					path: {
						project_id: projectId,
						branch_id: branchId,
						client_id: clientId,
					},
				}),
			),
		rotateNeonAuthOAuthClientSecret: (
			projectId: string,
			branchId: string,
			clientId: string,
		) =>
			call(() =>
				raw.rotateNeonAuthOAuthClientSecret({
					client,
					path: {
						project_id: projectId,
						branch_id: branchId,
						client_id: clientId,
					},
				}),
			),
		createBranchNeonAuthNewUser: (
			projectId: string,
			branchId: string,
			data: NonNullable<raw.CreateBranchNeonAuthNewUserData["body"]>,
		) =>
			call(() =>
				raw.createBranchNeonAuthNewUser({
					client,
					path: { project_id: projectId, branch_id: branchId },
					body: data,
				}),
			),
		deleteBranchNeonAuthUser: (
			projectId: string,
			branchId: string,
			authUserId: string,
		) =>
			call(() =>
				raw.deleteBranchNeonAuthUser({
					client,
					path: {
						project_id: projectId,
						branch_id: branchId,
						auth_user_id: authUserId,
					},
				}),
			),
		updateNeonAuthUserRole: (
			projectId: string,
			branchId: string,
			authUserId: string,
			data: NonNullable<raw.UpdateNeonAuthUserRoleData["body"]>,
		) =>
			call(() =>
				raw.updateNeonAuthUserRole({
					client,
					path: {
						project_id: projectId,
						branch_id: branchId,
						auth_user_id: authUserId,
					},
					body: data,
				}),
			),

		// ─── Function Triggers ───────────────────────────────────────────────
		listProjectBranchTriggers: (projectId: string, branchId: string) =>
			call(() =>
				raw.listProjectBranchTriggers({
					client,
					path: { project_id: projectId, branch_id: branchId },
				}),
			),
		getProjectBranchTrigger: (
			projectId: string,
			branchId: string,
			triggerId: string,
		) =>
			call(() =>
				raw.getProjectBranchTrigger({
					client,
					path: {
						project_id: projectId,
						branch_id: branchId,
						trigger_id: triggerId,
					},
				}),
			),
		createProjectBranchTrigger: (
			projectId: string,
			branchId: string,
			data: NonNullable<raw.CreateProjectBranchTriggerData["body"]>,
		) =>
			call(() =>
				raw.createProjectBranchTrigger({
					client,
					path: { project_id: projectId, branch_id: branchId },
					body: data,
				}),
			),
		updateProjectBranchTrigger: (
			projectId: string,
			branchId: string,
			triggerId: string,
			data: NonNullable<raw.UpdateProjectBranchTriggerData["body"]>,
		) =>
			call(() =>
				raw.updateProjectBranchTrigger({
					client,
					path: {
						project_id: projectId,
						branch_id: branchId,
						trigger_id: triggerId,
					},
					body: data,
				}),
			),
		deleteProjectBranchTrigger: (
			projectId: string,
			branchId: string,
			triggerId: string,
		) =>
			call(() =>
				raw.deleteProjectBranchTrigger({
					client,
					path: {
						project_id: projectId,
						branch_id: branchId,
						trigger_id: triggerId,
					},
				}),
			),

		// ─── Branch credentials ──────────────────────────────────────────────
		listCredentials: (projectId: string, branchId: string) =>
			call(() =>
				raw.listCredentials({
					client,
					path: { project_id: projectId, branch_id: branchId },
				}),
			),
		createCredential: (
			projectId: string,
			branchId: string,
			data: NonNullable<raw.CreateCredentialData["body"]>,
		) =>
			call(() =>
				raw.createCredential({
					client,
					path: { project_id: projectId, branch_id: branchId },
					body: data,
				}),
			),
		revokeCredential: (
			projectId: string,
			branchId: string,
			tokenId: string,
		) =>
			call(() =>
				raw.revokeCredential({
					client,
					path: {
						project_id: projectId,
						branch_id: branchId,
						token_id: tokenId,
					},
				}),
			),
		revealCredential: (
			projectId: string,
			branchId: string,
			tokenId: string,
		) =>
			call(() =>
				raw.revealCredential({
					client,
					path: {
						project_id: projectId,
						branch_id: branchId,
						token_id: tokenId,
					},
				}),
			),
		rotateCredential: (
			projectId: string,
			branchId: string,
			tokenId: string,
		) =>
			call(() =>
				raw.rotateCredential({
					client,
					path: {
						project_id: projectId,
						branch_id: branchId,
						token_id: tokenId,
					},
				}),
			),
	};
};

/** The neonctl API client — a thin fetch-based façade over `@neon/sdk`. */
export type NeonApiClient = ReturnType<typeof getApiClient>;
