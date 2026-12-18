import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createNeonClient } from "./client.js";
import { NeonApiError, NeonNotFoundError } from "./errors.js";

const CF_RAY = "8f1d2c3b4a596877-SJC";
const REQUEST_ID = "5b1c3c5e-0d6f-4f43-9a52-1f0c2f1d7e10";
const PROXY_REQUEST_ID = "proxy-req-1";

let server: Server;
let baseUrl: string;

beforeAll(async () => {
	server = createServer((req, res) => {
		const path = req.url?.split("?")[0];
		if (path === "/projects/edge-timeout") {
			// The page Cloudflare serves when the origin does not answer in time.
			res.writeHead(524, {
				"content-type": "text/html",
				"cf-ray": CF_RAY,
			}).end(
				"<html><body>A timeout occurred. Ray ID: 8f1d2c3b4a596877</body></html>",
			);
		} else if (path === "/projects/missing") {
			res.writeHead(404, {
				"content-type": "application/json",
				"cf-ray": CF_RAY,
				"x-neon-ret-request-id": REQUEST_ID,
			}).end(
				JSON.stringify({
					request_id: REQUEST_ID,
					code: "",
					message: "project not found",
				}),
			);
		} else if (path === "/projects/bad-gateway") {
			res.writeHead(502, {
				"content-type": "text/plain",
				"cf-ray": CF_RAY,
				"x-neon-ret-request-id": REQUEST_ID,
			}).end("bad gateway");
		} else if (path === "/projects/both-headers") {
			res.writeHead(502, {
				"content-type": "text/plain",
				"x-neon-ret-request-id": REQUEST_ID,
				"x-request-id": PROXY_REQUEST_ID,
			}).end("bad gateway");
		} else if (path === "/projects/proxy") {
			res.writeHead(502, {
				"content-type": "text/plain",
				"x-request-id": PROXY_REQUEST_ID,
			}).end("bad gateway");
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
	await new Promise<void>((resolve) => server.close(() => resolve()));
});

const getProject = (projectId: string) =>
	createNeonClient({ apiKey: "k", baseUrl }).projects.get({ projectId });

describe("ids that identify a failed request", () => {
	it("keeps the Ray ID of a response Cloudflare generated itself", async () => {
		const { error } = await getProject("edge-timeout");

		expect(error).toBeInstanceOf(NeonApiError);
		if (!(error instanceof NeonApiError)) throw new Error("unreachable");
		expect(error.kind).toBe("api");
		expect(error.status).toBe(524);
		expect(error.cfRay).toBe(CF_RAY);
		expect(error.requestId).toBeUndefined();
	});

	it("keeps the Ray ID next to the request id of a Neon error", async () => {
		const { error } = await getProject("missing");

		expect(error).toBeInstanceOf(NeonNotFoundError);
		if (!(error instanceof NeonNotFoundError))
			throw new Error("unreachable");
		expect(error.requestId).toBe(REQUEST_ID);
		expect(error.cfRay).toBe(CF_RAY);
	});

	it("reads the request id from the header when the body has none", async () => {
		const { error } = await getProject("bad-gateway");

		expect(error).toBeInstanceOf(NeonApiError);
		if (!(error instanceof NeonApiError)) throw new Error("unreachable");
		expect(error.status).toBe(502);
		expect(error.requestId).toBe(REQUEST_ID);
		expect(error.cfRay).toBe(CF_RAY);
	});

	it("prefers X-Neon-Ret-Request-Id over X-Request-Id", async () => {
		const { error } = await getProject("both-headers");

		expect(error).toBeInstanceOf(NeonApiError);
		if (!(error instanceof NeonApiError)) throw new Error("unreachable");
		expect(error.requestId).toBe(REQUEST_ID);
	});

	it("falls back to X-Request-Id, as a proxy in front of the API may set", async () => {
		const { error } = await getProject("proxy");

		expect(error).toBeInstanceOf(NeonApiError);
		if (!(error instanceof NeonApiError)) throw new Error("unreachable");
		expect(error.requestId).toBe(PROXY_REQUEST_ID);
		expect(error.cfRay).toBeUndefined();
	});

	it("leaves both undefined when the response carries neither", async () => {
		const { error } = await getProject("plain");

		expect(error).toBeInstanceOf(NeonNotFoundError);
		if (!(error instanceof NeonNotFoundError))
			throw new Error("unreachable");
		expect(error.requestId).toBeUndefined();
		expect(error.cfRay).toBeUndefined();
	});
});
