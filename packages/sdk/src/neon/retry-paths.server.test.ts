import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Operation } from "../client/types.gen.js";
import { createNeonClient } from "./client.js";

/**
 * List pages and readiness polls against a real HTTP server that fails chosen requests
 * before answering them normally. `Retry-After: 0` keeps each retry immediate.
 */

let server: Server;
let baseUrl: string;
const received: string[] = [];
/** The `Authorization` header of each request in `received`. */
const tokens: (string | undefined)[] = [];
const DROP = 0;
/** Failures to answer before a normal reply, per `METHOD path[?cursor=…]`. `DROP` closes the socket. */
const failures = new Map<
	string,
	{ status: number; count: number; retryAfter: string | undefined }
>();

const running: Operation = {
	id: "op-1",
	project_id: "p-1",
	action: "create_branch",
	status: "running",
	failures_count: 0,
	created_at: "2026-01-01T00:00:00Z",
	updated_at: "2026-01-01T00:00:00Z",
	total_duration_ms: 0,
};

function reply(key: string): { status: number; body?: unknown } {
	switch (key) {
		case "GET /projects":
			return {
				status: 200,
				body: {
					projects: [{ id: "p-1" }],
					pagination: { cursor: "c1" },
				},
			};
		case "GET /projects?cursor=c1":
			return {
				status: 200,
				body: { projects: [{ id: "p-2" }], pagination: {} },
			};
		case "POST /projects/p-1/branches":
			return {
				status: 201,
				body: {
					branch: { id: "br-1", project_id: "p-1" },
					operations: [running],
				},
			};
		case "GET /projects/p-1/operations/op-1":
			return {
				status: 200,
				body: { operation: { ...running, status: "finished" } },
			};
		case "POST /projects/p-1/branches/br-1/realtime":
			return { status: 202 };
		case "GET /projects/p-1/branches/br-1/realtime":
			return { status: 200, body: { enabled: true, pending: false } };
		case "POST /projects/p-1/branches/br-1/logs/query":
			return {
				status: 200,
				body: { logs: [{ message: "a" }], is_truncated: false },
			};
		case "POST /projects/p-1/branches/br-2/logs/query":
			return {
				status: 200,
				body: { logs: [{ message: "a" }], is_truncated: true },
			};
		default:
			return { status: 404, body: { message: `no route for ${key}` } };
	}
}

beforeAll(async () => {
	server = createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://localhost");
		const cursor = url.searchParams.get("cursor");
		const key = `${req.method} ${url.pathname}${cursor ? `?cursor=${cursor}` : ""}`;
		received.push(key);
		tokens.push(req.headers.authorization);
		req.resume();
		req.on("end", () => {
			const failure = failures.get(key);
			if (failure && failure.count > 0) {
				failure.count -= 1;
				if (failure.status === DROP) {
					req.socket.destroy();
					return;
				}
				res.writeHead(failure.status, {
					"content-type": "application/json",
					...(failure.retryAfter === undefined
						? {}
						: { "retry-after": failure.retryAfter }),
				});
				res.end(JSON.stringify({ message: "unavailable" }));
				return;
			}
			const { status, body } = reply(key);
			if (body === undefined) {
				res.writeHead(status);
				res.end();
				return;
			}
			res.writeHead(status, { "content-type": "application/json" });
			res.end(JSON.stringify(body));
		});
	});
	await new Promise<void>((resolve) =>
		server.listen(0, "127.0.0.1", resolve),
	);
	const { port } = server.address() as AddressInfo;
	baseUrl = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
	server.closeAllConnections?.();
	await new Promise<void>((resolve, reject) =>
		server.close((error) => (error ? reject(error) : resolve())),
	);
});

beforeEach(() => {
	received.length = 0;
	tokens.length = 0;
	failures.clear();
});

function fail(key: string, count: number, status = 503, retryAfter = "0") {
	failures.set(key, { status, count, retryAfter });
}

/** Answer 401 without a `Retry-After`, as the Neon API does. */
function rejectToken(key: string, count: number) {
	failures.set(key, { status: 401, count, retryAfter: undefined });
}

describe("list pages", () => {
	it("retry a 503 on a single page", async () => {
		fail("GET /projects", 1);
		const neon = createNeonClient({ apiKey: "k", baseUrl, retries: 2 });

		const { data, error } = await neon.projects.list().page();

		expect(error).toBeUndefined();
		expect(data?.items).toEqual([{ id: "p-1" }]);
		expect(received).toEqual(["GET /projects", "GET /projects"]);
	});

	it("retry a 503 on a later page of a walk", async () => {
		fail("GET /projects?cursor=c1", 2);
		const neon = createNeonClient({ apiKey: "k", baseUrl, retries: 2 });

		const { data, error } = await neon.projects.list().all();

		expect(error).toBeUndefined();
		expect(data).toEqual([{ id: "p-1" }, { id: "p-2" }]);
		expect(received).toEqual([
			"GET /projects",
			"GET /projects?cursor=c1",
			"GET /projects?cursor=c1",
			"GET /projects?cursor=c1",
		]);
	});

	it("send a page once with retries: 0", async () => {
		fail("GET /projects", 1);
		const neon = createNeonClient({ apiKey: "k", baseUrl, retries: 0 });

		const { error } = await neon.projects.list().page();

		expect(error).toMatchObject({ kind: "api", status: 503 });
		expect(received).toEqual(["GET /projects"]);
	});

	it.each([500, 502])("retry a %i on a single page", async (status) => {
		fail("GET /projects", 1, status);
		const neon = createNeonClient({ apiKey: "k", baseUrl, retries: 2 });

		const { data, error } = await neon.projects.list().page();

		expect(error).toBeUndefined();
		expect(data?.items).toEqual([{ id: "p-1" }]);
		expect(received).toEqual(["GET /projects", "GET /projects"]);
	});

	it("return the last 503 once retries run out", async () => {
		fail("GET /projects", 3);
		const neon = createNeonClient({ apiKey: "k", baseUrl, retries: 2 });

		const { error } = await neon.projects.list().all();

		expect(error).toMatchObject({ kind: "api", status: 503 });
		expect(received).toEqual([
			"GET /projects",
			"GET /projects",
			"GET /projects",
		]);
	});

	it("retry a GET whose connection dropped", async () => {
		fail("GET /projects", 1, DROP);
		const neon = createNeonClient({ apiKey: "k", baseUrl, retries: 2 });

		const { data, error } = await neon.projects.list().page();

		expect(error).toBeUndefined();
		expect(data?.items).toEqual([{ id: "p-1" }]);
		expect(received).toEqual(["GET /projects", "GET /projects"]);
	});

	it("retry a 503 on a logs.query POST", async () => {
		const query = "POST /projects/p-1/branches/br-1/logs/query";
		fail(query, 1);
		const neon = createNeonClient({ apiKey: "k", baseUrl, retries: 2 });

		const { data, error } = await neon.logs
			.query({ projectId: "p-1", branchId: "br-1" })
			.all();

		expect(error).toBeUndefined();
		expect(data).toEqual([{ message: "a" }]);
		expect(received).toEqual([query, query]);
	});

	it("send a truncated logs page with no cursor once", async () => {
		const neon = createNeonClient({ apiKey: "k", baseUrl, retries: 2 });

		const { error } = await neon.logs
			.query({ projectId: "p-1", branchId: "br-2" })
			.all();

		expect(error?.kind).toBe("client");
		expect(received).toEqual([
			"POST /projects/p-1/branches/br-2/logs/query",
		]);
	});

	it("stop at an abort during the retry delay", async () => {
		fail("GET /projects", 1, 503, "5");
		const neon = createNeonClient({ apiKey: "k", baseUrl, retries: 2 });
		const controller = new AbortController();
		setTimeout(() => controller.abort(), 50);
		const started = Date.now();

		const { error } = await neon.projects
			.list(undefined, { signal: controller.signal })
			.all();

		expect(error?.kind).toBe("aborted");
		expect(Date.now() - started).toBeLessThan(5_000);
		expect(received).toEqual(["GET /projects"]);
	});
});

describe("readiness polls", () => {
	it("retry a 503 on an operation poll after a mutation", async () => {
		fail("GET /projects/p-1/operations/op-1", 1);
		const neon = createNeonClient({
			apiKey: "k",
			baseUrl,
			retries: 2,
			wait: { pollIntervalMs: 1 },
		});

		const { data, error } = await neon.branches.create({
			projectId: "p-1",
		});

		expect(error).toBeUndefined();
		expect(data?.id).toBe("br-1");
		expect(received).toEqual([
			"POST /projects/p-1/branches",
			"GET /projects/p-1/operations/op-1",
			"GET /projects/p-1/operations/op-1",
		]);
	});

	it.each([
		500, 502,
	])("retry a %i on an operation poll without repeating the mutation", async (status) => {
		fail("GET /projects/p-1/operations/op-1", 1, status);
		const neon = createNeonClient({
			apiKey: "k",
			baseUrl,
			retries: 2,
			wait: { pollIntervalMs: 1 },
		});

		const { data, error } = await neon.branches.create({
			projectId: "p-1",
		});

		expect(error).toBeUndefined();
		expect(data?.id).toBe("br-1");
		expect(received).toEqual([
			"POST /projects/p-1/branches",
			"GET /projects/p-1/operations/op-1",
			"GET /projects/p-1/operations/op-1",
		]);
	});

	it("retry a 503 in operations.waitFor", async () => {
		fail("GET /projects/p-1/operations/op-1", 1);
		const neon = createNeonClient({ apiKey: "k", baseUrl, retries: 2 });

		const { error } = await neon.operations.waitFor(
			{ operations: [running] },
			{ pollIntervalMs: 1 },
		);

		expect(error).toBeUndefined();
		expect(received).toEqual([
			"GET /projects/p-1/operations/op-1",
			"GET /projects/p-1/operations/op-1",
		]);
	});

	it("retry a 503 on a Realtime state read", async () => {
		fail("GET /projects/p-1/branches/br-1/realtime", 1);
		const neon = createNeonClient({
			apiKey: "k",
			baseUrl,
			retries: 2,
			wait: { pollIntervalMs: 1 },
		});

		const { error } = await neon.realtime.enable({
			projectId: "p-1",
			branchId: "br-1",
		});

		expect(error).toBeUndefined();
		expect(received).toEqual([
			"POST /projects/p-1/branches/br-1/realtime",
			"GET /projects/p-1/branches/br-1/realtime",
			"GET /projects/p-1/branches/br-1/realtime",
		]);
	});

	it("retry a Realtime state read whose connection dropped", async () => {
		fail("GET /projects/p-1/branches/br-1/realtime", 1, DROP);
		const neon = createNeonClient({
			apiKey: "k",
			baseUrl,
			retries: 2,
			wait: { pollIntervalMs: 1 },
		});

		const { error } = await neon.realtime.enable({
			projectId: "p-1",
			branchId: "br-1",
		});

		expect(error).toBeUndefined();
		expect(received).toEqual([
			"POST /projects/p-1/branches/br-1/realtime",
			"GET /projects/p-1/branches/br-1/realtime",
			"GET /projects/p-1/branches/br-1/realtime",
		]);
	});

	it("stop retrying when Retry-After does not fit the wait budget", async () => {
		fail("GET /projects/p-1/operations/op-1", 1, 503, "5");
		const neon = createNeonClient({ apiKey: "k", baseUrl, retries: 2 });

		const { error } = await neon.operations.waitFor(
			{ operations: [running] },
			{ pollIntervalMs: 1, timeoutMs: 1_000 },
		);

		expect(error).toMatchObject({ kind: "api", status: 503 });
		expect(received).toEqual(["GET /projects/p-1/operations/op-1"]);
	});

	it("report an abort during the retry delay as an aborted wait", async () => {
		fail("GET /projects/p-1/operations/op-1", 1, 503, "5");
		const neon = createNeonClient({ apiKey: "k", baseUrl, retries: 2 });
		const controller = new AbortController();
		setTimeout(() => controller.abort(), 50);
		const started = Date.now();

		const { error } = await neon.operations.waitFor(
			{ operations: [running] },
			{ pollIntervalMs: 1, signal: controller.signal },
		);

		expect(error).toMatchObject({
			kind: "aborted",
			message: "Waiting for operations was aborted by its signal.",
		});
		expect(Date.now() - started).toBeLessThan(5_000);
		expect(received).toEqual(["GET /projects/p-1/operations/op-1"]);
	});
});

describe("a 5xx other than 503", () => {
	const read = "GET /projects/p-1/operations/op-1";

	it.each([
		500, 502,
	])("is retried on a GET that answered %i", async (status) => {
		fail(read, 1, status);
		const neon = createNeonClient({ apiKey: "k", baseUrl });

		const { data, error } = await neon.operations.get({
			projectId: "p-1",
			operationId: "op-1",
		});

		expect(error).toBeUndefined();
		expect(data?.id).toBe("op-1");
		expect(received).toEqual([read, read]);
	});

	it("is returned once another retry would not fit the deadline", async () => {
		fail(read, 5, 500, "1");
		const neon = createNeonClient({
			apiKey: "k",
			baseUrl,
			retries: 5,
			requestTimeoutMs: 1_900,
		});

		const { error } = await neon.operations.get({
			projectId: "p-1",
			operationId: "op-1",
		});

		expect(error).toMatchObject({ kind: "api", status: 500 });
		expect(received).toEqual([read, read]);
	});

	it.each([504, 524])("is not retried when it is a %i", async (status) => {
		fail(read, 1, status);
		const neon = createNeonClient({ apiKey: "k", baseUrl });

		const { error } = await neon.operations.get({
			projectId: "p-1",
			operationId: "op-1",
		});

		expect(error).toMatchObject({ kind: "api", status });
		expect(received).toEqual([read]);
	});

	it.each([
		500, 502,
	])("is not retried on a mutation that answered %i", async (status) => {
		const mutations = [
			"POST /projects/p-1/branches",
			"PATCH /projects/p-1",
			"DELETE /projects/p-1",
		];
		for (const mutation of mutations) fail(mutation, 1, status);
		const neon = createNeonClient({ apiKey: "k", baseUrl });

		const results = [
			await neon.branches.create({ projectId: "p-1" }),
			await neon.projects.update({ projectId: "p-1", name: "new" }),
			await neon.projects.delete({ projectId: "p-1" }),
		];

		for (const { error } of results) {
			expect(error).toMatchObject({ kind: "api", status });
		}
		expect(received).toEqual(mutations);
	});
});

describe("a 401 to an OAuth token", () => {
	const page = "GET /projects";
	const create = "POST /projects/p-1/branches";

	it("sends the request again after a second", async () => {
		rejectToken(page, 1);
		const neon = createNeonClient({ apiKey: "oauth-token", baseUrl });
		const started = Date.now();

		const { data, error } = await neon.projects.list().page();

		expect(error).toBeUndefined();
		expect(data?.items.map((project) => project.id)).toEqual(["p-1"]);
		expect(received).toEqual([page, page]);
		expect(Date.now() - started).toBeGreaterThanOrEqual(990);
	});

	it("waits the second even when `Retry-After` asks for less", async () => {
		fail(page, 1, 401, "0");
		const neon = createNeonClient({ apiKey: "oauth-token", baseUrl });
		const started = Date.now();

		const { error } = await neon.projects.list().page();

		expect(error).toBeUndefined();
		expect(received).toEqual([page, page]);
		expect(Date.now() - started).toBeGreaterThanOrEqual(990);
	});

	it("sends a mutation again, since the API did not act on it", async () => {
		rejectToken(create, 1);
		const neon = createNeonClient({ apiKey: "oauth-token", baseUrl });

		const { data, error } = await neon.branches.create(
			{ projectId: "p-1", name: "dev" },
			{ waitForReadiness: false },
		);

		expect(error).toBeUndefined();
		expect(data?.id).toBe("br-1");
		expect(received).toEqual([create, create]);
	});

	it("reads an `apiKey` function again for the second request", async () => {
		rejectToken(page, 1);
		let issued = 0;
		const neon = createNeonClient({
			apiKey: () => `oauth-token-${++issued}`,
			baseUrl,
		});

		const { error } = await neon.projects.list().page();

		expect(error).toBeUndefined();
		expect(tokens).toEqual([
			"Bearer oauth-token-1",
			"Bearer oauth-token-2",
		]);
	});

	it("returns a second 401, whatever `retries` allows", async () => {
		rejectToken(page, 5);
		const neon = createNeonClient({
			apiKey: "oauth-token",
			baseUrl,
			retries: 4,
		});

		const { error } = await neon.projects.list().page();

		expect(error?.kind).toBe("auth");
		expect(received).toEqual([page, page]);
	});

	it("is recovered on an operation poll after a mutation", async () => {
		const poll = "GET /projects/p-1/operations/op-1";
		rejectToken(poll, 1);
		const neon = createNeonClient({
			apiKey: "oauth-token",
			baseUrl,
			wait: { pollIntervalMs: 1 },
		});

		const { error } = await neon.branches.create(
			{ projectId: "p-1", name: "dev" },
			{ waitForReadiness: true },
		);

		expect(error).toBeUndefined();
		expect(received).toEqual([create, poll, poll]);
	});

	it("is returned at once with `retries: 0`", async () => {
		rejectToken(page, 1);
		const neon = createNeonClient({
			apiKey: "oauth-token",
			baseUrl,
			retries: 0,
		});

		const { error } = await neon.projects.list().page();

		expect(error?.kind).toBe("auth");
		expect(received).toEqual([page]);
	});

	it("is returned, not turned into a timeout, when the deadline is under a second", async () => {
		rejectToken(page, 1);
		const neon = createNeonClient({
			apiKey: "oauth-token",
			baseUrl,
			requestTimeoutMs: 900,
		});

		const { error } = await neon.projects.list().page();

		expect(error?.kind).toBe("auth");
		expect(received).toEqual([page]);
	});
});

it("returns a 401 to a Neon API key at once", async () => {
	rejectToken("GET /projects", 1);
	const neon = createNeonClient({ apiKey: "napi_revoked", baseUrl });

	const { error } = await neon.projects.list().page();

	expect(error?.kind).toBe("auth");
	expect(received).toEqual(["GET /projects"]);
});
