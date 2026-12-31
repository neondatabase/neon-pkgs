import type { WebSocketLike } from "@neon/realtime/client";
import { expect, it } from "vitest";
import { createRealtimeClient } from "./realtime-client.js";

type Listener = (() => void) | ((event: { data: unknown }) => void);
class Socket implements WebSocketLike {
	readyState = 0;
	readonly sent: Record<string, unknown>[] = [];
	private listeners = new Map<string, Listener>();
	addEventListener(type: "open", listener: () => void): void;
	addEventListener(
		type: "message",
		listener: (event: { data: unknown }) => void,
	): void;
	addEventListener(type: "close", listener: () => void): void;
	addEventListener(type: "error", listener: () => void): void;
	addEventListener(type: string, listener: Listener): void {
		this.listeners.set(type, listener);
	}
	send(data: string): void {
		this.sent.push(JSON.parse(data));
	}
	close(): void {
		this.readyState = 3;
	}
	open(): void {
		this.readyState = 1;
		(this.listeners.get("open") as (() => void) | undefined)?.();
		this.receive({ type: "ready" });
	}
	receive(message: object): void {
		(
			this.listeners.get("message") as
				| ((event: { data: unknown }) => void)
				| undefined
		)?.({ data: JSON.stringify(message) });
	}
}

it("sends TanStack identity through the real core client", () => {
	const socket = new Socket();
	const client = createRealtimeClient({
		url: "ws://live.test",
		webSocketFactory: () => socket,
	});
	try {
		const capability = `${Buffer.from(JSON.stringify({ alg: "dir", enc: "A256GCM", v: 2 })).toString("base64url")}..a.YQ.c`;
		client.subscribe({
			capability,
			queryFingerprint: "1".repeat(64),
			expiresAt: Date.now() + 300_000,
		});
		socket.open();
		const connect = socket.sent.find(
			(message) => message.type === "client_info",
		);
		expect(connect).toBeDefined();
		expect(JSON.parse(String(connect?.metadata))).toMatchObject({
			sdk: "javascript",
			wrapper: "tanstack_db",
		});
	} finally {
		client.close();
	}
});
