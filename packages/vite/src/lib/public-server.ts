import {
	createServer,
	type IncomingMessage,
	request,
	type Server,
} from "node:http";
import {
	createServer as createHttpsServer,
	type ServerOptions,
} from "node:https";
import { connect } from "node:net";
import { isHostAllowed } from "host-validation-middleware";
import type { ResolvedServerOptions } from "vite";

/** Hosts a request may name besides localhost and IP addresses, or `true` for every host. */
export type AllowedHosts = readonly string[] | true;

/** The hosts that Vite accepts itself with these options. */
export function allowedHostsOf({
	allowedHosts,
	hmr,
	host,
	origin,
}: Pick<
	ResolvedServerOptions,
	"allowedHosts" | "hmr" | "host" | "origin"
>): AllowedHosts {
	if (allowedHosts === true) return true;
	// Vite has the option since 6.0.9.
	const hosts = [...(allowedHosts ?? [])];
	if (typeof host === "string") hosts.push(host);
	if (typeof hmr === "object" && hmr.host) hosts.push(hmr.host);
	if (origin && URL.canParse(origin)) hosts.push(new URL(origin).hostname);
	return hosts;
}

/**
 * The server behind a public port. It forwards each request to the socket that `target` returns,
 * and answers 403 for a host that is not allowed, as Vite does.
 */
export function createPublicServer({
	allowedHosts,
	target,
	tls,
}: {
	allowedHosts: AllowedHosts;
	/** Resolves once a process can answer, or to nothing when it did not start. */
	target: () => Promise<string | undefined>;
	tls?: ServerOptions;
}): Server {
	const refusal = ({ headers: { host } }: IncomingMessage) => {
		if (allowedHosts === true || isHostAllowed(host, allowedHosts)) return;
		const name = JSON.stringify(host?.replace(/:\d+$/, ""));
		return `Blocked request. This host (${name}) is not allowed.\nTo allow this host, add ${name} to \`server.allowedHosts\` in vite.config.js.`;
	};

	const server = tls ? createHttpsServer(tls) : createServer();
	server.on("request", async (incoming, outgoing) => {
		const problem = refusal(incoming);
		if (problem !== undefined) {
			outgoing.writeHead(403, { "content-type": "text/plain" });
			outgoing.end(problem);
			return;
		}
		const socketPath = await target();
		if (socketPath === undefined || outgoing.destroyed) {
			outgoing.destroy();
			return;
		}
		const upstream = request({
			agent: false,
			headers: incoming.rawHeaders,
			method: incoming.method,
			path: incoming.url,
			setHost: false,
			socketPath,
		});
		upstream.once("response", (response) => {
			// The rest of the request would hold up the next one on this connection.
			if (!incoming.complete) outgoing.shouldKeepAlive = false;
			outgoing.writeHead(
				response.statusCode ?? 502,
				response.statusMessage,
				endToEndHeaders(response.rawHeaders),
			);
			// An event stream can be open for a while before it sends anything.
			outgoing.flushHeaders();
			response.pipe(outgoing);
			response.once("error", () => outgoing.destroy());
		});
		upstream.once("error", () => {
			if (!outgoing.writableEnded) outgoing.destroy();
		});
		// The Function can answer without reading the whole request.
		upstream.once("close", () => incoming.resume());
		outgoing.once("close", () => upstream.destroy());
		incoming.pipe(upstream);
	});
	server.on("upgrade", async (incoming, socket, head) => {
		socket.on("error", () => socket.destroy());
		const problem = refusal(incoming);
		if (problem !== undefined) {
			socket.end(
				`HTTP/1.1 403 Forbidden\r\nconnection: close\r\ncontent-type: text/plain\r\ncontent-length: ${Buffer.byteLength(problem)}\r\n\r\n${problem}`,
			);
			return;
		}
		const socketPath = await target();
		if (socketPath === undefined || socket.destroyed) {
			socket.destroy();
			return;
		}
		const upstream = connect(socketPath);
		upstream.on("error", () => socket.destroy());
		upstream.once("close", () => socket.destroy());
		socket.once("close", () => upstream.destroy());
		upstream.write(requestHead(incoming), "latin1");
		upstream.write(head);
		socket.pipe(upstream).pipe(socket);
	});
	return server;
}

/** Leaves out what describes the connection to the process and not the one to the client. */
function endToEndHeaders(raw: string[]): string[] {
	return raw.filter((_, i) => {
		const name = raw[i - (i % 2)]?.toLowerCase();
		return name !== "connection" && name !== "keep-alive";
	});
}

function requestHead({ method, rawHeaders, url }: IncomingMessage): string {
	const lines = [`${method} ${url} HTTP/1.1`];
	for (let i = 0; i < rawHeaders.length; i += 2) {
		lines.push(`${rawHeaders[i]}: ${rawHeaders[i + 1]}`);
	}
	return `${lines.join("\r\n")}\r\n\r\n`;
}
