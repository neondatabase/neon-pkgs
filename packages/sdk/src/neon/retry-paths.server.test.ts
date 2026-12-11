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
const DROP = 0;
/** Failures to answer before a normal reply, per `METHOD path[?cursor=…]`. `DROP` closes the socket. */
const failures = new Map<
	string,
	{ status: number; count: number; retryAfter: string }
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
		case "GET /telemetry/v1/projects/p-1/branches/br-1/loki/api/v1/query_range":
			return {
				status: 200,
				body: {
					status: "success",
					data: { resultType: "streams", result: [] },
				},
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
					"retry-after": failure.retryAfter,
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
	failures.clear();
});

function fail(key: string, count: number, status = 503, retryAfter = "0") {
	failures.set(key, { status, count, retryAfter });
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

	it("do not retry a 500", async () => {
		fail("GET /projects", 1, 500);
		const neon = createNeonClient({ apiKey: "k", baseUrl, retries: 2 });

		const { error } = await neon.projects.list().page();

		expect(error).toMatchObject({ kind: "api", status: 500 });
		expect(received).toEqual(["GET /projects"]);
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

	it("retries a 503 on a Loki query", async () => {
		const query =
			"GET /telemetry/v1/projects/p-1/branches/br-1/loki/api/v1/query_range";
		fail(query, 1);
		const neon = createNeonClient({ apiKey: "k", baseUrl, retries: 2 });
		const { data, error } = await neon.logs.loki.queryRange({
			projectId: "p-1",
			branchId: "br-1",
			query: "{}",
		});
		expect(error).toBeUndefined();
		expect(data?.data.result).toEqual([]);
		expect(received).toEqual([query, query]);
	});

	it("does not retry a metadata budget failure", async () => {
		const query =
			"GET /telemetry/v1/projects/p-1/branches/br-1/loki/api/v1/query_range";
		fail(query, 1, 422);
		const neon = createNeonClient({ apiKey: "k", baseUrl, retries: 2 });
		const { error } = await neon.logs.loki.queryRange({
			projectId: "p-1",
			branchId: "br-1",
			query: "{}",
			includeMetadata: true,
		});
		expect(error).toBeDefined();
		expect(received).toEqual([query]);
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
