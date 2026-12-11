import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
	afterAll,
	beforeAll,
	describe,
	expect,
	expectTypeOf,
	it,
} from "vitest";
import { createClient, createConfig, getProject } from "../raw.js";
import { createNeonClient } from "./client.js";
import {
	NeonAbortError,
	NeonNetworkError,
	NeonNotFoundError,
	NeonRequestTimeoutError,
} from "./errors.js";

/**
 * Responses whose body stops partway, over the runtime's own `fetch` and a real socket.
 * The headers arrive, so the client has a `Response`; the failure happens while reading it.
 */

function dropAfter(res: ServerResponse, status: number, partial: string) {
	res.writeHead(status, {
		"content-type": "application/json",
		"content-length": "100000",
	});
	res.write(partial, () => res.socket?.destroy());
}

let server: Server;
let baseUrl: string;

beforeAll(async () => {
	server = createServer((req, res) => {
		const path = req.url?.split("?")[0] ?? "";
		if (path.endsWith("/objects/drop/download")) {
			res.writeHead(200, {
				"content-type": "application/octet-stream",
				"content-length": "8192",
			});
			res.write(Buffer.alloc(4096, 1), () => res.socket?.destroy());
		} else if (path === "/projects/drop") {
			dropAfter(res, 200, '{"project":{"id":"dr');
		} else if (path === "/projects/drop-502") {
			dropAfter(res, 502, '{"message":"bad gat');
		} else if (path === "/projects/stall") {
			res.writeHead(200, {
				"content-type": "application/json",
				"content-length": "100000",
			});
			res.write('{"project":{"id":"st');
		} else {
			res.writeHead(404, { "content-type": "application/json" }).end(
				'{"code":"","message":"project not found"}',
			);
		}
	});
	await new Promise<void>((resolve) =>
		server.listen(0, "127.0.0.1", resolve),
	);
	const { port } = server.address() as AddressInfo;
	baseUrl = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
	server.closeAllConnections();
	await new Promise<void>((resolve) => server.close(() => resolve()));
});

const neon = () => createNeonClient({ apiKey: "k", baseUrl, retries: 0 });

/** Aborts `controller` once the response headers are in, so the abort lands mid-body. */
const abortAfterHeaders =
	(controller: AbortController, reason?: unknown): typeof fetch =>
	async (input, init) => {
		const response = await fetch(input, init);
		controller.abort(reason);
		return response;
	};

describe("a response body that stops partway", () => {
	it("is a network error on an ergonomic call", async () => {
		const { error } = await neon().projects.get({ projectId: "drop" });

		expect(error).toBeInstanceOf(NeonNetworkError);
		expect(error?.kind).toBe("network");
		if (!(error instanceof NeonNetworkError))
			throw new Error("unreachable");
		expect(error.reason).toBe("UND_ERR_SOCKET");
		expect(error.message).toBe(
			"Network error: the Neon API's 200 response ended before its body was complete (UND_ERR_SOCKET).",
		);
	});

	it("is a network error even when the status was an error", async () => {
		const { error } = await neon().projects.get({ projectId: "drop-502" });

		expect(error).toBeInstanceOf(NeonNetworkError);
		expect(error?.message).toContain("Neon API's 502 response");
	});

	it("is a network error when a custom fetch times out while the body is read", async () => {
		const timedFetch: typeof fetch = async (input, init) => {
			const timeout = new AbortController();
			const response = await fetch(input, {
				...init,
				signal: timeout.signal,
			});
			timeout.abort(
				new DOMException(
					"The operation was aborted due to timeout",
					"TimeoutError",
				),
			);
			return response;
		};
		const { error } = await createNeonClient({
			apiKey: "k",
			baseUrl,
			retries: 0,
			fetch: timedFetch,
		}).projects.get({ projectId: "stall" });

		expect(error).toBeInstanceOf(NeonNetworkError);
		expect(error?.kind).toBe("network");
		if (!(error instanceof NeonNetworkError))
			throw new Error("unreachable");
		expect(error.reason).toMatch(/aborted/);
	});

	it("is a network error from neon.request", async () => {
		const { error } = await neon().request({
			method: "GET",
			path: "/projects/drop",
		});

		expect(error).toBeInstanceOf(NeonNetworkError);
	});

	it("is a network error on a raw call", async () => {
		const client = createClient(createConfig({ baseUrl, auth: () => "k" }));
		const { error } = await getProject({
			client,
			path: { project_id: "drop" },
		});

		expect(error).toBeInstanceOf(NeonNetworkError);
	});

	it("is an abort on a raw call whose signal fires while the body is read", async () => {
		const controller = new AbortController();
		const client = createClient(
			createConfig({
				baseUrl,
				auth: () => "k",
				fetch: abortAfterHeaders(controller),
			}),
		);
		const { error } = await getProject({
			client,
			path: { project_id: "stall" },
			signal: controller.signal,
		});

		expect(error).toBeInstanceOf(NeonAbortError);
	});

	it("is an abort on a raw call whose signal fires with a reason while the body is read", async () => {
		const controller = new AbortController();
		const client = createClient(
			createConfig({
				baseUrl,
				auth: () => "k",
				fetch: abortAfterHeaders(controller, new Error("shutdown")),
			}),
		);
		const { error } = await getProject({
			client,
			path: { project_id: "stall" },
			signal: controller.signal,
		});

		expect(error).toBeInstanceOf(NeonAbortError);
	});

	it("is an abort on an ergonomic call whose signal fires while the body is read", async () => {
		const controller = new AbortController();
		const { error } = await createNeonClient({
			apiKey: "k",
			baseUrl,
			fetch: abortAfterHeaders(controller),
		}).projects.get({ projectId: "stall" }, { signal: controller.signal });

		expect(error).toBeInstanceOf(NeonAbortError);
	});

	it("is a timeout when requestTimeoutMs runs out while the body is read", async () => {
		const { error } = await createNeonClient({
			apiKey: "k",
			baseUrl,
			requestTimeoutMs: 200,
		}).projects.get({ projectId: "stall" });

		expect(error).toBeInstanceOf(NeonRequestTimeoutError);
	});

	it("leaves a complete error response an API error", async () => {
		const { error } = await neon().projects.get({ projectId: "missing" });

		expect(error).toBeInstanceOf(NeonNotFoundError);
		expect(error?.message).toBe("project not found");
	});
});

describe("storage.objects.get", () => {
	it("is a network error when the connection drops mid-download", async () => {
		const result = await neon().storage.objects.get({
			projectId: "p-1",
			branchId: "br-1",
			bucketName: "files",
			objectKey: "drop",
		});

		expectTypeOf(result.data).toEqualTypeOf<Blob | undefined>();
		expect(result.data).toBeUndefined();
		expect(result.error).toBeInstanceOf(NeonNetworkError);
		if (!(result.error instanceof NeonNetworkError))
			throw new Error("unreachable");
		expect(result.error.reason).toBe("UND_ERR_SOCKET");
	});
});
