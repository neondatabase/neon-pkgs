import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createClient, createConfig, getProject } from "../raw.js";
import { createNeonClient } from "./client.js";

interface Received {
	authorization: string | undefined;
	cookie: string | undefined;
}

let server: Server;
let baseUrl: string;
const received: Received[] = [];

beforeAll(async () => {
	server = createServer((req, res) => {
		received.push({
			authorization: req.headers.authorization,
			cookie: req.headers.cookie,
		});
		res.writeHead(200, { "content-type": "application/json" }).end(
			JSON.stringify({ project: { id: "p-1" } }),
		);
	});
	await new Promise<void>((resolve) =>
		server.listen(0, "127.0.0.1", resolve),
	);
	const { port } = server.address() as AddressInfo;
	baseUrl = `http://127.0.0.1:${port}/api/v2`;
});

afterAll(async () => {
	await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
	received.length = 0;
});

describe("API key transport", () => {
	it("sends the key only as a bearer header and reads an apiKey function once per request", async () => {
		let reads = 0;
		const neon = createNeonClient({
			apiKey: async () => {
				reads += 1;
				return "test-key";
			},
			baseUrl,
			retries: 0,
		});
		const res = await neon.projects.get({ projectId: "p-1" });
		expect(res.error).toBeUndefined();
		expect(received).toEqual([
			{ authorization: "Bearer test-key", cookie: undefined },
		]);
		expect(reads).toBe(1);
	});

	it("does the same for a raw operation on a client built from createConfig", async () => {
		let reads = 0;
		const client = createClient(
			createConfig({
				auth: () => {
					reads += 1;
					return "test-key";
				},
				baseUrl,
			}),
		);
		const res = await getProject({ client, path: { project_id: "p-1" } });
		expect(res.error).toBeUndefined();
		expect(received).toEqual([
			{ authorization: "Bearer test-key", cookie: undefined },
		]);
		expect(reads).toBe(1);
	});
});
