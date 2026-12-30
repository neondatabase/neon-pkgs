import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ContentType, getApiClient, isNeonApiError } from "./api.js";

/** The Neon API can answer 401 to a valid OAuth token and accept it a moment later. */

let server: Server;
let apiHost: string;
let rejections = 0;
const received: { route: string; body: string }[] = [];

beforeAll(async () => {
	server = createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => {
			received.push({
				route: `${req.method} ${req.url}`,
				body: Buffer.concat(chunks).toString(),
			});
			const rejected = rejections > 0;
			if (rejected) rejections -= 1;
			res.writeHead(rejected ? 401 : 200, {
				"Content-Type": "application/json",
			});
			res.end(
				JSON.stringify(
					rejected ? { message: "Unauthorized" } : { id: "user-1" },
				),
			);
		});
	});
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

beforeEach(() => {
	rejections = 0;
	received.length = 0;
});

const statusOf = async (call: Promise<unknown>) => {
	const error = await call.then(
		() => undefined,
		(thrown: unknown) => thrown,
	);
	if (!isNeonApiError(error)) throw error ?? new Error("expected a failure");
	return error.status;
};

describe("a 401 to an OAuth token", () => {
	it("sends a typed call again after a second", async () => {
		rejections = 1;
		const started = Date.now();

		const { data } = await getApiClient({
			apiKey: "oauth-token",
			apiHost,
		}).getCurrentUserInfo();

		expect(data.id).toBe("user-1");
		expect(received).toHaveLength(2);
		expect(Date.now() - started).toBeGreaterThanOrEqual(990);
	});

	it("sends a write again with the same body", async () => {
		rejections = 1;

		await getApiClient({ apiKey: "oauth-token", apiHost }).request({
			path: "/projects",
			method: "POST",
			body: { project: { name: "app" } },
		});

		const sent = {
			route: "POST /projects",
			body: '{"project":{"name":"app"}}',
		};
		expect(received).toEqual([sent, sent]);
	});

	it("sends a multipart upload again with its file", async () => {
		rejections = 1;
		const form = new FormData();
		form.set("zip", new Blob(["archive-bytes"]), "function.zip");

		await getApiClient({ apiKey: "oauth-token", apiHost }).request({
			path: "/deploy",
			method: "POST",
			body: form,
			type: ContentType.FormData,
		});

		expect(received).toHaveLength(2);
		for (const { body } of received)
			expect(body).toContain("archive-bytes");
	});

	it("reports a second 401", async () => {
		rejections = 5;
		const api = getApiClient({ apiKey: "oauth-token", apiHost });

		expect(await statusOf(api.getCurrentUserInfo())).toBe(401);
		expect(received).toHaveLength(2);

		expect(
			await statusOf(api.request({ path: "/projects", method: "GET" })),
		).toBe(401);
		expect(received).toHaveLength(4);
	});
});

it("reports a 401 to a Neon API key at once", async () => {
	rejections = 5;
	const api = getApiClient({ apiKey: "napi_revoked", apiHost });

	expect(await statusOf(api.getCurrentUserInfo())).toBe(401);
	expect(
		await statusOf(api.request({ path: "/projects", method: "GET" })),
	).toBe(401);
	expect(received).toHaveLength(2);
});
