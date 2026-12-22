import { type IncomingMessage, request } from "node:http";
import { text } from "node:stream/consumers";
import type { ServerOptions } from "vite";
import { expect, test, vi } from "vitest";
import { copyFixture, startApp } from "./app";

/** `fetch` does not let a caller set `Host`. */
const send = (
	url: string,
	headers: Record<string, string>,
	body: string | Buffer = "",
) =>
	new Promise<{ status: number | undefined; body: string }>(
		(resolve, reject) => {
			const read = async (response: IncomingMessage) =>
				resolve({
					status: response.statusCode,
					body: await text(response),
				});
			request(url, { headers, method: body ? "POST" : "GET" })
				.once("error", reject)
				.once("response", read)
				.once("upgrade", (response, socket) => {
					socket.once("data", (data) => {
						socket.destroy();
						resolve({
							status: response.statusCode,
							body: `${response.headers["x-path"]} ${data}`,
						});
					});
					socket.write("ping");
				})
				.end(body);
		},
	);

const chatOf = async (server: ServerOptions = {}) => {
	const { client } = await startApp(await copyFixture(), { server });
	return client.functionUrl("chat");
};
const upgrade = { connection: "Upgrade", upgrade: "echo" };

test("a host that Vite refuses is refused for a Function, and the answer names the option", async () => {
	const chat = await chatOf();
	const { port } = new URL(chat);
	for (const host of [
		`localhost:${port}`,
		`127.0.0.1:${port}`,
		`[::1]:${port}`,
		`app.localhost:${port}`,
	]) {
		expect((await send(chat, { host })).status).toBe(200);
	}
	for (const headers of [{}, upgrade]) {
		const host = `example.com:${port}`;
		const refused = await send(chat, { ...headers, host });
		expect(refused.status).toBe(403);
		expect(refused.body).toContain(
			'add "example.com" to `server.allowedHosts`',
		);
	}
});

test("server.allowedHosts opens a Function to the hosts it opens Vite to", async () => {
	const chat = await chatOf({
		allowedHosts: [".tunnel.example"],
		origin: "http://assets.example",
	});
	const status = async (host: string) => (await send(chat, { host })).status;
	expect(await status("a.tunnel.example")).toBe(200);
	expect(await status("assets.example")).toBe(200);
	expect(await status("tunnel.example.com")).toBe(403);
	const every = await chatOf({ allowedHosts: true });
	expect((await send(every, { host: "example.com" })).status).toBe(200);
});

test("the process of a Function listens on no port", async () => {
	const handles = await (await fetch(`${await chatOf()}/handles`)).json();
	expect(handles).toContain("pipe");
	expect(handles).not.toContain("tcp");
});

test("a WebSocket handshake reaches the Function, and data flows both ways", async () => {
	const url = `${await chatOf()}/room?id=1`;
	expect(await send(url, upgrade)).toEqual({
		status: 101,
		body: "/room?id=1 ping",
	});
});

test("bodies pass through whole, and a Function can answer before it read one", async () => {
	const chat = await chatOf();
	const body = Buffer.alloc(20_000_000, 1);
	const { status, body: size } = await send(`${chat}/size`, {}, body);
	expect([status, size]).toEqual([200, String(body.length)]);
	for (let i = 0; i < 3; i++) {
		const response = await fetch(`${chat}/refuse`, {
			body: "x".repeat(1000),
			method: "POST",
		});
		expect(response.status).toBe(413);
	}
});

test("a stream opens before its first event, and the Function sees the client leave", async () => {
	const chat = await chatOf();
	const client = new AbortController();
	const stream = await fetch(`${chat}/stream`, { signal: client.signal });
	expect(stream.headers.get("content-type")).toBe("text/event-stream");
	client.abort();
	await vi.waitFor(async () => {
		const closed = await fetch(`${chat}/closed-streams`);
		expect(await closed.json()).toBe(1);
	});
});
