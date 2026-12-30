import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Agent, Dispatcher } from "undici";
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { getApiClient, isNeonApiError, withoutUndiciTimeouts } from "./api.js";
import { isNetworkError } from "./errors.js";
import { fromSdkError, getNeonClient } from "./neon_client.js";

/**
 * What the user sees when the Neon API accepts a connection and then never answers.
 *
 * The CLI installs its own request timeout inside a custom `fetch`, so the failure comes
 * back through `@neon/sdk`'s wrapper rather than as a bare `DOMException`. That is the
 * detail the classification has to survive: a timeout must stay a timeout, and must not be
 * reported as a connectivity problem the user is told to go and check.
 */

let server: Server;
let apiHost: string;

beforeAll(async () => {
	// Accept the connection, then never respond.
	server = createServer(() => {});
	await new Promise<void>((resolve) =>
		server.listen(0, "127.0.0.1", resolve),
	);
	const { port } = server.address() as AddressInfo;
	apiHost = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
	server.closeAllConnections?.();
	await new Promise<void>((resolve, reject) =>
		server.close((error) => (error ? reject(error) : resolve())),
	);
});

describe("a request that times out", () => {
	async function timeoutError() {
		const api = getApiClient({
			apiKey: "test",
			apiHost,
			requestTimeoutMs: 150,
		});
		try {
			await api.listProjects({});
			throw new Error("expected the request to time out");
		} catch (err) {
			return err;
		}
	}

	it("is reported as a timeout, not as a connectivity failure", async () => {
		const err = await timeoutError();

		expect(isNeonApiError(err)).toBe(true);
		if (!isNeonApiError(err)) return;

		// ECONNABORTED is the CLI's timeout code, deliberately kept out of
		// NETWORK_ERROR_CODES so a timeout is not reported as "check your connection".
		expect(err.code).toBe("ECONNABORTED");
		expect(err.message).toBe("Request timed out");
	});

	it("is not classified as a network error, so the connectivity advice is not shown", async () => {
		// The regression: the SDK wraps a transport failure with a message beginning
		// "Network error: ...", which `isNetworkError`'s message pattern matches. A 60s
		// timeout was therefore reported as "Could not reach the Neon API. Please check
		// your internet connection", which is wrong and unactionable — the connection is
		// fine and the request did reach the server.
		expect(isNetworkError(await timeoutError())).toBe(false);
	});

	it("does not carry a status, since no response arrived", async () => {
		const err = await timeoutError();
		if (!isNeonApiError(err)) throw new Error("expected a NeonApiError");
		expect(err.status).toBeUndefined();
	});

	it("classifies the low-level request() escape hatch the same way", async () => {
		// A different code path from the generated client, sharing one fetch wrapper.
		const api = getApiClient({
			apiKey: "test",
			apiHost,
			requestTimeoutMs: 150,
		});
		try {
			await api.request({ path: "projects", method: "GET" });
			throw new Error("expected the request to time out");
		} catch (err) {
			if (!isNeonApiError(err)) throw err;
			expect(err.code).toBe("ECONNABORTED");
			expect(err.message).toBe("Request timed out");
		}
	});

	it("times out at request()'s own timeoutMs, ahead of the client's", async () => {
		const api = getApiClient({ apiKey: "test", apiHost });
		const started = Date.now();
		try {
			await api.request({
				path: "projects",
				method: "GET",
				timeoutMs: 150,
			});
			throw new Error("expected the request to time out");
		} catch (err) {
			if (!isNeonApiError(err)) throw err;
			expect(err.code).toBe("ECONNABORTED");
			expect(err.message).toBe("Request timed out");
		}
		// The client's 60 s default would hold the test until Vitest's own timeout.
		expect(Date.now() - started).toBeLessThan(5_000);
	});

	it("classifies the @neon/sdk client path the same way", async () => {
		const neon = getNeonClient({
			apiKey: "test",
			apiHost,
			requestTimeoutMs: 150,
		});
		const err = await neon.organizations.apiKeys
			.list({ orgId: "org-1" })
			.then(
				() => new Error("expected the request to time out"),
				(error: unknown) => fromSdkError(error, apiHost),
			);
		if (!isNeonApiError(err)) throw err;
		expect(err.code).toBe("ECONNABORTED");
		expect(isNetworkError(err)).toBe(false);
	});
});

describe("an invalid requestTimeoutMs", () => {
	it("is refused when the client is built, not surfaced as a connection failure", () => {
		// Left unvalidated, each of these reaches AbortSignal.timeout inside the fetch
		// wrapper and comes back as "check your internet connection" — the failure this
		// whole file exists to prevent. `0` and 2**31 are worse: both are accepted, and
		// both make every request time out at once.
		for (const requestTimeoutMs of [
			-1,
			0,
			1.5,
			Number.NaN,
			Number.POSITIVE_INFINITY,
			2 ** 31,
		]) {
			expect(() =>
				getApiClient({ apiKey: "test", apiHost, requestTimeoutMs }),
			).toThrow(/requestTimeoutMs must be a whole number/);
		}
	});

	it("accepts the boundary values", () => {
		expect(() =>
			getApiClient({ apiKey: "test", apiHost, requestTimeoutMs: 1 }),
		).not.toThrow();
		expect(() =>
			getApiClient({
				apiKey: "test",
				apiHost,
				requestTimeoutMs: 2 ** 31 - 1,
			}),
		).not.toThrow();
	});

	it("is refused as a request() timeoutMs too, before anything is sent", async () => {
		const api = getApiClient({ apiKey: "test", apiHost });
		for (const timeoutMs of [0, 1.5, 2 ** 31]) {
			await expect(
				api.request({ path: "projects", method: "GET", timeoutMs }),
			).rejects.toThrow(/must be a whole number/);
		}
	});
});

describe("a request() slower than the client's timeout", () => {
	let slow: Server;
	let slowHost: string;

	beforeAll(async () => {
		// Answers, but only after the client's own timeout has passed.
		slow = createServer((_req, res) => {
			setTimeout(() => {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end('{"ok":true}');
			}, 400);
		});
		await new Promise<void>((resolve) =>
			slow.listen(0, "127.0.0.1", resolve),
		);
		const { port } = slow.address() as AddressInfo;
		slowHost = `http://127.0.0.1:${port}`;
	});

	afterAll(async () => {
		slow.closeAllConnections?.();
		await new Promise<void>((resolve, reject) =>
			slow.close((error) => (error ? reject(error) : resolve())),
		);
	});

	it("succeeds when its timeoutMs allows for it", async () => {
		const api = getApiClient({
			apiKey: "test",
			apiHost: slowHost,
			requestTimeoutMs: 100,
		});
		const { data } = await api.request<{ ok: boolean }>({
			path: "projects",
			method: "GET",
			timeoutMs: 5_000,
		});
		expect(data).toEqual({ ok: true });
	});

	it("is answered through the dispatcher a timeout over 5 minutes uses", async () => {
		// That dispatcher is undici's npm build, while `fetch` is Node's own.
		const api = getApiClient({
			apiKey: "test",
			apiHost: slowHost,
			requestTimeoutMs: 100,
		});
		const { data } = await api.request<{ ok: boolean }>({
			path: "projects",
			method: "GET",
			timeoutMs: 6 * 60_000,
		});
		expect(data).toEqual({ ok: true });
	});

	it("still times out at the client's timeout without one", async () => {
		// Calibrates the case above: the server really is slower than the client allows.
		const api = getApiClient({
			apiKey: "test",
			apiHost: slowHost,
			requestTimeoutMs: 100,
		});
		await expect(
			api.request({ path: "projects", method: "GET" }),
		).rejects.toMatchObject({ code: "ECONNABORTED" });
	});
});

describe("the dispatcher a request is sent through", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	async function dispatcherFor(timeoutMs?: number): Promise<unknown> {
		const send = vi.fn(
			async (_input: unknown, _init?: { dispatcher?: unknown }) =>
				new Response("{}", { status: 200 }),
		);
		vi.stubGlobal("fetch", send);
		const api = getApiClient({ apiKey: "test", apiHost });
		await api.request({
			path: "projects",
			method: "GET",
			...(timeoutMs === undefined ? {} : { timeoutMs }),
		});
		expect(send).toHaveBeenCalledOnce();
		return send.mock.calls[0][1]?.dispatcher;
	}

	it("is the global one while undici's own 5-minute timeouts cannot fire first", async () => {
		expect(await dispatcherFor()).toBeUndefined();
		expect(await dispatcherFor(300_000)).toBeUndefined();
	});

	it("turns undici's 5-minute timeouts off for a longer request", async () => {
		// Otherwise a deploy the console answers after 5 to 6 minutes of work fails with
		// UND_ERR_HEADERS_TIMEOUT before the request's own timeout.
		// An Agent, or an EnvHttpProxyAgent when a proxy is configured.
		const dispatcher = await dispatcherFor(6 * 60_000);
		expect(dispatcher).toBeInstanceOf(Dispatcher);
		expect(await dispatcherFor(12 * 60_000)).toBe(dispatcher);
	});
});

describe("withoutUndiciTimeouts", () => {
	let late: Server;
	let lateUrl: string;

	beforeAll(async () => {
		// Sends its headers 2 s after the request: undici's timers fire up to about a second
		// late, so a shorter wait can be answered before the agent's 100 ms timeout fires.
		late = createServer((_req, res) => {
			setTimeout(() => {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end('{"ok":true}');
			}, 2_000);
		});
		await new Promise<void>((resolve) =>
			late.listen(0, "127.0.0.1", resolve),
		);
		const { port } = late.address() as AddressInfo;
		lateUrl = `http://127.0.0.1:${port}/`;
	});

	afterAll(async () => {
		late.closeAllConnections?.();
		await new Promise<void>((resolve, reject) =>
			late.close((error) => (error ? reject(error) : resolve())),
		);
	});

	// Stands in for undici's 300 s default, which is too long to wait out.
	const impatient = () =>
		new Agent({ headersTimeout: 100, bodyTimeout: 100 });

	it("overrides the timeouts the agent was built with", async () => {
		const response = await fetch(lateUrl, {
			dispatcher: withoutUndiciTimeouts(impatient()),
		} as RequestInit);
		expect(await response.json()).toEqual({ ok: true });
	});

	it("calibration: the agent alone gives up first", async () => {
		await expect(
			fetch(lateUrl, { dispatcher: impatient() } as RequestInit),
		).rejects.toMatchObject({
			cause: { code: "UND_ERR_HEADERS_TIMEOUT" },
		});
	});
});
