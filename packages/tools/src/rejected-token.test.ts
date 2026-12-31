import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { NeonClientError } from "@neon/sdk";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
} from "vitest";
import { createNeonTools } from "./index.js";

/**
 * Tool requests that `@neon/sdk` has no method for, against a real HTTP server. The Neon API
 * can answer 401 to a valid OAuth token and accept it a moment later.
 */

const SHARED = "GET /projects/shared";
const CREATE = "POST /projects/p-1/branches";
const DELETE = "DELETE /projects/p-1/branches/br-1";
const branch = {
	id: "br-1",
	name: "mcp-migration-1",
	project_id: "p-1",
	parent_id: "br-main",
};

let server: Server;
let baseUrl: string;
const received: string[] = [];
/** Routes to answer 401 the first time. */
const rejectOnce = new Set<string>();
const replies = new Map<string, () => unknown>();

beforeAll(async () => {
	server = createServer((req, res) => {
		const { pathname } = new URL(req.url ?? "/", "http://localhost");
		const route = `${req.method} ${pathname}`;
		received.push(route);
		req.resume();
		req.on("end", () => {
			const rejected = rejectOnce.delete(route);
			const reply = replies.get(route);
			res.writeHead(rejected ? 401 : reply ? 200 : 400, {
				"content-type": "application/json",
			});
			res.end(
				JSON.stringify(
					rejected
						? { message: "Unauthorized" }
						: (reply?.() ?? { message: "no compute" }),
				),
			);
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
	rejectOnce.clear();
	replies.clear();
});

const setup = () =>
	createNeonTools({
		apiKey: "oauth-token",
		baseUrl,
		tools: ["resources.search", "migrations.prepare"],
	});

describe("the shared projects of a search", () => {
	const search = () =>
		setup()["resources.search"].execute({ query: "shared" });

	beforeEach(() => {
		replies.set("GET /users/me/organizations", () => ({
			organizations: [],
		}));
	});

	test("are listed when the token is rejected once", async () => {
		rejectOnce.add(SHARED);
		replies.set(SHARED, () => ({
			projects: [{ id: "p-1", name: "shared-app" }],
			pagination: {},
		}));
		replies.set("GET /projects/p-1/branches", () => ({
			branches: [],
			pagination: {},
		}));
		replies.set("GET /projects/p-1/endpoints", () => ({ endpoints: [] }));
		replies.set("GET /projects/p-1/snapshots", () => ({ snapshots: [] }));

		const { data } = await search();

		expect(data.results.map((result) => result.id)).toEqual([
			"project:p-1",
		]);
		expect(received.filter((route) => route === SHARED)).toHaveLength(2);
	});

	test("fail as an API problem, not the caller's, when the answer has no projects", async () => {
		replies.set(SHARED, () => ({}));

		await expect(search()).rejects.toBeInstanceOf(NeonClientError);
	});
});

describe("the temporary branch of a migration", () => {
	const prepare = (signal?: AbortSignal) =>
		setup()["migrations.prepare"].execute(
			{ project_id: "p-1", migration_sql: "select 1" },
			{ apiKey: "oauth-token", signal },
		);

	beforeEach(() => {
		replies.set(CREATE, () => ({ branch, operations: [] }));
		replies.set(DELETE, () => ({ branch, operations: [] }));
	});

	test("is created when the token is rejected once, and deleted when a later step fails", async () => {
		rejectOnce.add(CREATE);

		await expect(prepare()).rejects.toThrow("no compute");

		expect(received.filter((route) => route === CREATE)).toHaveLength(2);
		expect(received.at(-1)).toBe(DELETE);
	});

	test("is deleted when the call is cancelled while the branch is created", async () => {
		const cancel = new AbortController();
		replies.set(CREATE, () => {
			cancel.abort();
			return { branch, operations: [] };
		});

		await expect(prepare(cancel.signal)).rejects.toThrow("aborted");

		expect(received).toEqual([CREATE, DELETE]);
	});

	test("is deleted when the answer has no operations", async () => {
		replies.set(CREATE, () => ({ branch }));

		await expect(prepare()).rejects.toThrow("operations");

		expect(received).toEqual([CREATE, DELETE]);
	});

	test("is not created when the call is already cancelled", async () => {
		await expect(prepare(AbortSignal.abort())).rejects.toThrow("aborted");

		expect(received).toEqual([]);
	});
});
