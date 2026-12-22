import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { functionBaseUrl } from "@neon/env";

let closedStreams = 0;

export default async (request: Request) => {
	const { pathname } = new URL(request.url);
	if (pathname === "/crash") setTimeout(() => process.exit(3), 10);
	if (pathname === "/size")
		return Response.json((await request.arrayBuffer()).byteLength);
	if (pathname === "/wrong-user") {
		return Response.json({ _tag: "WrongUser" }, { status: 412 });
	}
	if (pathname === "/headers") {
		return Response.json(Object.fromEntries(request.headers));
	}
	if (pathname === "/refuse") return new Response("no", { status: 413 });
	if (pathname === "/closed-streams") return Response.json(closedStreams);
	if (pathname === "/stream") {
		// Sends nothing until the client leaves.
		const body = new ReadableStream({
			cancel: () => {
				closedStreams++;
			},
		});
		return new Response(body, {
			headers: { "content-type": "text/event-stream" },
		});
	}
	if (pathname === "/handles") {
		const report: { libuv: { type: string }[] } = JSON.parse(
			JSON.stringify(process.report.getReport()),
		);
		return Response.json(report.libuv.map(({ type }) => type));
	}
	return Response.json({ api: functionBaseUrl("api"), pid: process.pid });
};

/** Answers with the path of the request and echoes what follows. */
export function upgrade(request: IncomingMessage, socket: Duplex) {
	socket.write(
		`HTTP/1.1 101 Switching Protocols\r\nupgrade: echo\r\nconnection: upgrade\r\nx-path: ${request.url}\r\n\r\n`,
	);
	socket.pipe(socket);
}
