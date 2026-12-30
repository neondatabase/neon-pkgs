import { checksFields, endpoints, problem } from "virtual:neon/endpoints";
import type { EndpointName, Input, Result } from "./endpoints.js";
import { findUnknownField } from "./find-unknown-field.js";
import { knownUrl } from "./function-url.js";
import type { KnownFields } from "./unknown-fields.js";

export interface CallOptions {
	/** Added to the headers of the request. */
	headers?: Record<string, string>;
	signal?: AbortSignal;
}

/** The API answered with an error status. */
export class CallError extends Error {
	override readonly name = "CallError";
	constructor(
		/** The endpoint, such as `projects.create`. */
		readonly endpoint: string,
		readonly status: number,
		/** The parsed JSON of the response, or its text. */
		readonly body: unknown,
	) {
		super(`${endpoint} answered ${status}`);
	}
}

/** An input that fits each endpoint in `Name`, for a name that is only known at runtime. */
type InputOfEvery<Name extends EndpointName> = (
	Name extends EndpointName
		? (input: Input<Name>) => void
		: never
) extends (input: infer Every) => void
	? Every
	: never;

/** What follows the name of the endpoint. `Given` is the type of the value that is passed. */
export type CallArguments<Name extends EndpointName, Given = unknown> =
	unknown extends InputOfEvery<Name>
		? [input?: undefined, options?: CallOptions]
		: [
				input: InputOfEvery<Name> &
					Given &
					KnownFields<Given, InputOfEvery<Name>>,
				options?: CallOptions,
			];

export interface AnyInput {
	params?: Record<string, unknown>;
	query?: Record<string, unknown>;
	payload?: unknown;
	headers?: Record<string, unknown>;
}

/**
 * Calls an endpoint of the registered API, with cookies, and returns its JSON.
 *
 * @throws {CallError} when the API answers with an error status.
 */
export function call<Name extends EndpointName, Given = unknown>(
	name: Name,
	...args: CallArguments<Name, Given>
): Promise<Result<Name>>;
export function call(
	name: string,
	input?: AnyInput,
	options?: CallOptions,
): Promise<unknown> {
	return send(name, input, options);
}

/** In milliseconds, before each new try. */
const PAUSES = [300, 900];

/** `call` without its types. */
export async function send(
	name: string,
	input: AnyInput = {},
	{ headers: extraHeaders, signal }: CallOptions = {},
): Promise<unknown> {
	if (problem !== undefined) throw new Error(`call: ${problem}`);
	const endpoint = endpoints[name];
	if (!endpoint)
		throw new TypeError(`call: the API has no endpoint "${name}"`);
	if ("unsupported" in endpoint) {
		throw new TypeError(
			`call: ${name} ${endpoint.unsupported}. Use fetch with functionUrl instead.`,
		);
	}

	const api = knownUrl("api");
	if (api === undefined) {
		throw new TypeError(
			'call: requests go to the Function "api", and neon.ts has none',
		);
	}
	const url = new URL(api + pathOf(endpoint.path, input.params ?? {}));
	const headers = new Headers();
	for (const [key, value] of Object.entries(input.headers ?? {})) {
		if (value !== undefined) headers.set(key, String(value));
	}
	addSearch(url.searchParams, input.query);

	let body: BodyInit | undefined;
	const { payload } = input;
	if (payload !== undefined) {
		if (payload instanceof FormData) body = payload;
		else if (endpoint.payload === undefined)
			addSearch(url.searchParams, payload);
		else {
			const { contentType, encoding } = endpoint.payload;
			headers.set("content-type", contentType);
			if (encoding === "Json") {
				body = JSON.stringify(payload);
				if (checksFields && endpoint.payload.shapes) {
					const path = findUnknownField(
						JSON.parse(body),
						endpoint.payload.shapes,
					);
					if (path) throw unknownField(name, path);
				}
			} else if (typeof payload === "string") body = payload;
			else {
				body = new URLSearchParams();
				addSearch(body, payload);
			}
		}
	}
	for (const [key, value] of Object.entries(extraHeaders ?? {})) {
		headers.set(key, value);
	}

	const request = () =>
		fetch(url, {
			body,
			credentials: "include",
			headers,
			method: endpoint.method,
			signal,
		});
	let response = await request();
	// On a server, a page would fail because many are rendered at once. Neon answers 429 before
	// `api` runs. An endpoint can answer it too, after a write, so only a read is sent again.
	const isRead = endpoint.method === "GET";
	const isServer = globalThis.location === undefined;
	for (const pause of isRead && isServer ? PAUSES : []) {
		if (response.status !== 429) break;
		await response.body?.cancel();
		// The requests that were refused together come back apart.
		const wait = pause * (0.5 + Math.random());
		await new Promise((done) => setTimeout(done, wait));
		response = await request();
	}
	const result = await readBody(response);
	if (!response.ok) throw new CallError(name, response.status, result);
	return result;
}

function unknownField(name: string, path: (string | number)[]): TypeError {
	const place = path.map((key) =>
		typeof key === "number" ? `[${key}]` : `.${key}`,
	);
	return new TypeError(
		`call: ${name} does not take ${JSON.stringify(path.at(-1))}, at payload${place.join("")}. Add it to the payload of the endpoint, or leave it out.`,
	);
}

function pathOf(path: string, params: Record<string, unknown>): string {
	return path.replace(
		/(\/?):(\w+)(?:\([^)]*\))?(\?)?/g,
		(_, slash: string, key: string, optional: string | undefined) => {
			const value = params[key];
			if (value === undefined && optional) return "";
			const text = String(value ?? "");
			// The URL parser would resolve `.` and `..` to another path.
			if (text === "" || text === "." || text === "..") {
				throw new TypeError(
					`call: ${JSON.stringify(text)} is not a valid "${key}"`,
				);
			}
			return slash + encodeURIComponent(text);
		},
	);
}

function addSearch(search: URLSearchParams, values: unknown): void {
	for (const [key, value] of Object.entries(values ?? {})) {
		for (const item of Array.isArray(value) ? value : [value]) {
			if (item !== undefined) search.append(key, String(item));
		}
	}
}

/** The JSON of a response, or its text. */
export async function readBody(response: Response): Promise<unknown> {
	const type = response.headers.get("content-type") ?? "";
	const origin = globalThis.location?.origin;
	if (response.url.startsWith(`${origin}/`) && type.startsWith("text/html")) {
		throw new Error(
			`${response.url} answered with a page (status ${response.status}). ${origin} has to forward /api/* to the Function "api" of the Neon branch.`,
		);
	}
	const text = await response.text();
	if (text === "") return undefined;
	return /[/+]json\b/.test(type) ? JSON.parse(text) : text;
}
