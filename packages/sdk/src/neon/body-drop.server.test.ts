import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createClient, createConfig, getProject } from "../raw.js";
import { createNeonClient } from "./client.js";
import {
	NeonAbortError,
	NeonClientError,
	NeonNetworkError,
	NeonNotFoundError,
	NeonRequestTimeoutError,
} from "./errors.js";

/**
 * Responses whose body stops partway, over the runtime's own `fetch` and a real socket.
 * The headers arrive, so the client has a `Response`; the failure happens while reading it.
 */

const FIRST_CHUNK = Buffer.alloc(4096, 1);
const SECOND_CHUNK = Buffer.alloc(4096, 2);

let server: Server;
let baseUrl: string;
/** Holds the rest of a download's body until a test calls it. */
let release: () => void;
let released: Promise<void>;

beforeEach(() => {
	released = new Promise<void>((resolve) => {
		release = resolve;
	});
});

function dropAfter(res: ServerResponse, status: number, partial: string) {
	res.writeHead(status, {
		"content-type": "application/json",
		"content-length": "100000",
	});
	res.write(partial, () => res.socket?.destroy());
}

async function download(res: ServerResponse, key: string) {
	if (key === "missing") {
		res.writeHead(404, { "content-type": "application/json" }).end(
			'{"code":"","message":"object not found"}',
		);
		return;
	}
	if (key === "empty") {
		res.writeHead(200, {
			"content-type": "application/octet-stream",
			"content-length": "0",
		}).end();
		return;
	}
	res.writeHead(200, {
		"content-type": "application/octet-stream",
		"content-length": String(FIRST_CHUNK.length + SECOND_CHUNK.length),
	});
	res.write(FIRST_CHUNK);
	await released;
	if (key === "whole") res.end(SECOND_CHUNK);
	if (key === "drop") res.socket?.destroy();
}

beforeAll(async () => {
	server = createServer((req, res) => {
		const path = req.url?.split("?")[0] ?? "";
		const object = /\/objects\/([^/]+)\/download$/.exec(path);
		if (object?.[1]) {
			void download(res, object[1]);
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

const object = (objectKey: string) => ({
	projectId: "p-1",
	branchId: "br-1",
	bucketName: "files",
	objectKey,
});

/** Aborts `controller` once the response headers are in, so the abort lands mid-body. */
const abortAfterHeaders =
	(controller: AbortController): typeof fetch =>
	async (input, init) => {
		const response = await fetch(input, init);
		controller.abort();
		return response;
	};

async function readAll(stream: ReadableStream<Uint8Array>): Promise<number> {
	let bytes = 0;
	for await (const chunk of stream) bytes += chunk.byteLength;
	return bytes;
}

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
		if (!(error instanceof NeonNetworkError))
			throw new Error("unreachable");
		expect(error.reason).toBe("The operation was aborted due to timeout");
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
	it("returns a stream before the object has finished downloading", async () => {
		const { data, error } = await neon().storage.objects.get(
			object("whole"),
		);

		expect(error).toBeUndefined();
		if (!data) throw new Error("unreachable");
		expect(data).toBeInstanceOf(ReadableStream);
		const reader = data.getReader();
		const first = await reader.read();
		expect(first.value?.byteLength).toBeGreaterThan(0);
		release();
		let bytes = first.value?.byteLength ?? 0;
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			bytes += value.byteLength;
		}
		expect(bytes).toBe(FIRST_CHUNK.length + SECOND_CHUNK.length);
	});

	it("errors the stream with a network error when the connection drops", async () => {
		const { data } = await neon().storage.objects.get(object("drop"));
		if (!data) throw new Error("unreachable");
		release();

		const failure = await readAll(data).then(
			() => undefined,
			(error: unknown) => error,
		);
		expect(failure).toBeInstanceOf(NeonNetworkError);
		if (!(failure instanceof NeonNetworkError))
			throw new Error("unreachable");
		expect(failure.reason).toBe("UND_ERR_SOCKET");
	});

	it("errors the stream with a network error under throwOnError too", async () => {
		const stream = await neon().storage.objects.get(object("drop"), {
			throwOnError: true,
		});
		release();

		await expect(readAll(stream)).rejects.toBeInstanceOf(NeonNetworkError);
	});

	it("errors the stream with an abort when the call's signal fires mid-download", async () => {
		const controller = new AbortController();
		const { data } = await neon().storage.objects.get(object("stall"), {
			signal: controller.signal,
		});
		if (!data) throw new Error("unreachable");
		const reader = data.getReader();
		await reader.read();
		controller.abort();

		await expect(reader.read()).rejects.toBeInstanceOf(NeonAbortError);
		release();
	});

	it("reports an abort that follows a drop nobody has read yet", async () => {
		const controller = new AbortController();
		const { data } = await neon().storage.objects.get(object("drop"), {
			signal: controller.signal,
		});
		if (!data) throw new Error("unreachable");
		release();
		await new Promise((resolve) => setTimeout(resolve, 100));
		controller.abort();

		await expect(readAll(data)).rejects.toBeInstanceOf(NeonAbortError);
		await new Promise((resolve) => setTimeout(resolve, 50));
	});

	it("leaves reading the stream outside requestTimeoutMs", async () => {
		const { data } = await createNeonClient({
			apiKey: "k",
			baseUrl,
			requestTimeoutMs: 100,
		}).storage.objects.get(object("whole"));
		if (!data) throw new Error("unreachable");
		await new Promise((resolve) => setTimeout(resolve, 300));
		release();

		expect(await readAll(data)).toBe(
			FIRST_CHUNK.length + SECOND_CHUNK.length,
		);
	});

	it("is a client error when the response has no ReadableStream body", async () => {
		const { error } = await createNeonClient({
			apiKey: "k",
			baseUrl,
			fetch: async () => new Response(null, { status: 200 }),
		}).storage.objects.get(object("whole"));

		expect(error).toBeInstanceOf(NeonClientError);
	});

	it("returns an empty stream for an empty object", async () => {
		const { data } = await neon().storage.objects.get(object("empty"));
		if (!data) throw new Error("unreachable");

		expect(await readAll(data)).toBe(0);
	});

	it("keeps API errors on the result channel", async () => {
		const { error } = await neon().storage.objects.get(object("missing"));

		expect(error).toBeInstanceOf(NeonNotFoundError);
	});
});
