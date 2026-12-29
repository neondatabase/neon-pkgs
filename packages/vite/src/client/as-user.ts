import {
	type AnyInput,
	type CallArguments,
	CallError,
	type CallOptions,
	type InputOfEvery,
	readBody,
	send,
} from "./call.js";
import type { EndpointName, Result } from "./endpoints.js";
import { functionUrl, takesToken } from "./function-url.js";

export interface AsUserOptions {
	/**
	 * Runs once, when nobody is signed in any more or somebody else is. The page still shows
	 * the data of the first user, so load it again.
	 */
	onSessionEnd: () => void;
}

/** Sends requests that the API refuses when they no longer come from the same user. */
export interface UserClient {
	/** `call`, as this user. */
	call: <Name extends EndpointName, Given = InputOfEvery<Name>>(
		name: Name,
		...args: CallArguments<Name, Given>
	) => Promise<Result<Name>>;
	/** `fetch` for a Function other than `api`, with a token instead of the session cookie. */
	fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
	/**
	 * The token that `fetch` sends, for a client that takes no `fetch`. It is renewed a minute
	 * before it expires, so ask for it again for each request.
	 */
	token: () => Promise<string>;
}

/** The API compares it with the user who is signed in, and answers 412 for another one. */
const EXPECTED_USER_HEADER = "x-expected-user-id";
const RENEW_BEFORE_MS = 60_000;

/** Makes requests as the user with this ID, who has to be the one who is signed in. */
export function asUser(
	userId: string,
	{ onSessionEnd }: AsUserOptions,
): UserClient {
	let current: { token: Promise<string>; renewAt: number } | undefined;
	let ended = false;
	const end = () => {
		current = undefined;
		if (ended) return;
		ended = true;
		onSessionEnd();
	};
	const check = (status: number, body: unknown) => {
		if (status === 401) end();
		if (status === 412 && isRecord(body) && body._tag === "WrongUser")
			end();
	};

	function call<Name extends EndpointName, Given = InputOfEvery<Name>>(
		name: Name,
		...args: CallArguments<Name, Given>
	): Promise<Result<Name>>;
	async function call(
		name: string,
		input?: AnyInput,
		options?: CallOptions,
	): Promise<unknown> {
		const headers = { ...options?.headers, [EXPECTED_USER_HEADER]: userId };
		try {
			return await send(name, input, { ...options, headers });
		} catch (error) {
			if (error instanceof CallError) check(error.status, error.body);
			throw error;
		}
	}

	const issueToken = async () => {
		const requestedAt = Date.now();
		const response = await globalThis.fetch(
			`${functionUrl("api")}/api/auth/token`,
			{ credentials: "include" },
		);
		const body = await readBody(response);
		if (!response.ok) {
			check(response.status, body);
			throw new CallError("GET /api/auth/token", response.status, body);
		}
		const { token, subject, lifetimeMs } = readToken(body);
		if (subject !== userId) {
			end();
			throw new Error("The token belongs to another user");
		}
		// The lifetime, because the clock of this device can be wrong.
		return { token, renewAt: requestedAt + lifetimeMs - RENEW_BEFORE_MS };
	};
	const token = () => {
		if (current && Date.now() < current.renewAt) return current.token;
		const issuing = issueToken();
		const next = {
			token: issuing.then(({ token }) => token),
			// Requests that start in the meantime share this one.
			renewAt: Number.POSITIVE_INFINITY,
		};
		issuing.then(
			({ renewAt }) => {
				next.renewAt = renewAt;
			},
			() => {
				if (current === next) current = undefined;
			},
		);
		current = next;
		return next.token;
	};

	return {
		call,
		token,
		async fetch(input, init) {
			const request = new Request(input, init);
			if (!takesToken(request.url)) {
				throw new TypeError(
					`fetch: ${request.url} is not on a Function other than "api", so it must not get the token. Use \`call\` for "api".`,
				);
			}
			request.headers.set("authorization", `Bearer ${await token()}`);
			request.headers.set(EXPECTED_USER_HEADER, userId);
			const response = await globalThis.fetch(request);
			const { status } = response;
			check(status, status === 412 && (await readBody(response.clone())));
			return response;
		},
	};
}

function readToken(body: unknown) {
	const token = isRecord(body) ? body.token : undefined;
	if (typeof token === "string") {
		const [, payload = ""] = token.split(".");
		const binary = atob(payload.replaceAll("-", "+").replaceAll("_", "/"));
		const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
		const claims: unknown = JSON.parse(
			new TextDecoder().decode(bytes) || "null",
		);
		if (
			isRecord(claims) &&
			typeof claims.exp === "number" &&
			typeof claims.iat === "number"
		) {
			const lifetimeMs = (claims.exp - claims.iat) * 1000;
			return { token, subject: claims.sub, lifetimeMs };
		}
	}
	throw new TypeError("GET /api/auth/token did not return a token");
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null;
