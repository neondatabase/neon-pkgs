import { readFile } from "node:fs/promises";
import { afterEach, expect, test, vi } from "vitest";
import { connect, watchNotes } from "./skill/client";

afterEach(() => {
	vi.unstubAllGlobals();
});

test("the example in the skill shows the rows of its sealed query", async () => {
	vi.stubEnv(
		"NEON_REALTIME_SECRET",
		`nrt_live_1${Buffer.alloc(32).toString("base64url")}`,
	);
	vi.stubEnv("DATABASE_URL", "postgres://user:pass@db.example.com/neondb");
	const { sealNotes } = await import("./skill/server");
	vi.stubGlobal("fetch", async () => Response.json(await sealNotes("ana")));
	vi.stubGlobal("WebSocket", OneNoteSocket);

	const show = vi.fn();
	const fail = vi.fn();
	const client = connect("wss://realtime.example.com");
	const stop = watchNotes(client, show, fail);
	await vi.waitFor(() =>
		expect(show).toHaveBeenLastCalledWith([{ id: "a", body: "hi" }]),
	);
	expect(fail).not.toHaveBeenCalled();
	stop();
	client.close();
});

test("the skill shows the files that are tested here", async () => {
	const read = (path: string) =>
		readFile(new URL(path, import.meta.url), "utf8");
	const skill = await read("../skills/neon-realtime-sdk/SKILL.md");
	const examples = [...skill.matchAll(/```ts\n(.*?)```/gs)];
	expect(examples.map(([, code]) => code)).toEqual([
		await read("skill/server.ts"),
		await read("skill/client.ts"),
	]);
});

/** Answers the first subscription with one row. */
class OneNoteSocket {
	readyState = 1;
	private receive: (event: { data: string }) => void = () => {};

	constructor() {
		setTimeout(() => this.answer({ type: "ready" }));
	}

	addEventListener(type: string, listener: () => void) {
		if (type === "message") this.receive = listener;
	}

	close() {
		this.readyState = 3;
	}

	send(data: string) {
		const { type, request_id } = JSON.parse(data);
		if (type !== "subscribe") return;
		const target = { live_id: "1", epoch: "1", baseline_sync_attempt: "1" };
		const column = { typmod: -1, codec: "pg_text" };
		this.answer({
			type: "subscribed",
			request_id,
			live_id: "1",
			epoch: "1",
			first_sequence: "1",
			columns: [
				{ ...column, name: "id", type_oid: 25 },
				{ ...column, name: "body", type_oid: 25 },
			],
		});
		this.answer({
			type: "baseline_sync_start",
			scope: { kind: "all" },
			...target,
			mvcc: { xmin: "1", xmax: "2", xip: [] },
		});
		this.answer({
			type: "baseline_sync_batch",
			...target,
			index: 0,
			rows: [{ row_key: "a".repeat(64), values: ["a", "hi"] }],
		});
		this.answer({ type: "baseline_sync_end", ...target, batch_count: 1 });
	}

	private answer(message: object) {
		this.receive({ data: JSON.stringify(message) });
	}
}
