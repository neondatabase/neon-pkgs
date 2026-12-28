import { readFile } from "node:fs/promises";
import { createRealtime, rawSql } from "@neon/realtime/server";
import { afterEach, expect, test, vi } from "vitest";
import { connect, createNotes } from "./skill/notes";

afterEach(() => {
	vi.unstubAllGlobals();
});

test("the example in the skill loads its rows and confirms two inserted ones", async () => {
	const realtime = createRealtime({
		secret: `nrt_live_1${Buffer.alloc(32).toString("base64url")}`,
		db: "neondb",
	});
	const inserted = vi.fn();
	vi.stubGlobal("fetch", async (path: string, init: { body?: string }) => {
		if (path === "/api/notes/live") {
			const query = rawSql("select id, body from notes");
			return Response.json(await realtime.seal({ query }));
		}
		inserted(JSON.parse(init.body ?? ""));
		return Response.json({ txid: "42" });
	});
	vi.stubGlobal("WebSocket", OneNoteSocket);

	const client = connect("wss://realtime.example.com");
	const notes = await createNotes(client);
	await notes.preload();
	expect(notes.get("a")).toMatchObject({ body: "hi" });

	const added = [
		{ id: "b", body: "one" },
		{ id: "c", body: "two" },
	];
	const insert = notes.insert(added);
	await vi.waitFor(() => expect(inserted).toHaveBeenCalledWith(added));
	OneNoteSocket.latest?.commit("42", added);
	await insert.when("settled");
	expect([...notes.keys()].sort()).toEqual(["a", "b", "c"]);
	await notes.cleanup();
	client.close();
});

test("the skill shows the file that is tested here", async () => {
	const read = (path: string) =>
		readFile(new URL(path, import.meta.url), "utf8");
	const skill = await read("../skills/neon-realtime-tanstack/SKILL.md");
	const examples = [...skill.matchAll(/```ts\n(.*?)```/gs)];
	expect(examples.map(([, code]) => code)).toEqual([
		await read("skill/notes.ts"),
	]);
});

/** Answers the first subscription with one row. */
class OneNoteSocket {
	static latest: OneNoteSocket | undefined;
	readyState = 1;
	private receive: (event: { data: string }) => void = () => {};

	constructor() {
		OneNoteSocket.latest = this;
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

	commit(txid: string, notes: { id: string; body: string }[]) {
		this.answer({ type: "open", publication_id: txid });
		this.answer({
			type: "keyed_results",
			publication_id: txid,
			index: 0,
			txids: [txid],
			targets: [{ live_id: "1", epoch: "1", sequence: "1" }],
			changes: notes.map(({ id, body }) => ({
				op: "upsert",
				row_key: id.repeat(64),
				values: [id, body],
			})),
		});
		this.answer({
			type: "commit",
			publication_id: txid,
			body_count: 1,
			frontier: { lsn: "0/10" },
		});
	}

	private answer(message: object) {
		this.receive({ data: JSON.stringify(message) });
	}
}
