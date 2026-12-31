import { describe, expect, it, vi } from "vitest";

import { ProtocolError } from "../protocol/codec.js";
import type { ServerMessage, WireRow } from "../protocol/messages.js";
import { BaselineSyncPublicationReconciler } from "./reconciler.js";
import {
	keyedPublication,
	ROW_A,
	ROW_B,
	ROW_C,
	resetPublication,
	row,
	target,
	upsert,
} from "./reconciler.test-helpers.js";

const start = (subsetId = "1", epoch = "1", firstSequence = "1") => ({
	type: "subset_start" as const,
	live_id: "9",
	epoch,
	subset_id: subsetId,
	first_sequence: firstSequence,
	mvcc: { xmin: "1", xmax: "10", xip: [] },
});
const batch = (
	rows: readonly WireRow[],
	subsetId = "1",
	index = 0,
	epoch = "1",
) => ({
	type: "subset_batch" as const,
	live_id: "9",
	epoch,
	subset_id: subsetId,
	index,
	rows: [...rows],
});
const end = (count = 1, subsetId = "1", epoch = "1") => ({
	type: "subset_end" as const,
	live_id: "9",
	epoch,
	subset_id: subsetId,
	batch_count: count,
});
const error = (
	subsetId = "1",
	epoch = "1",
): Extract<ServerMessage, { type: "subset_error" }> => ({
	type: "subset_error",
	live_id: "9",
	epoch,
	subset_id: subsetId,
	code: "subset_failed",
	message: "Read failed",
	sqlstate: "57014",
});

function setup() {
	const reconciler = new BaselineSyncPublicationReconciler();
	const sink = target();
	reconciler.add({
		liveId: "9",
		epoch: "1",
		firstSequence: "1",
		columnCount: 1,
		mode: "on-demand",
		target: sink,
	});
	const observer = { completed: vi.fn(), failed: vi.fn() };
	const handle = reconciler.registerSubset("9", "1", observer);
	return { reconciler, sink, observer, handle };
}

describe("finite subset reconciliation", () => {
	it("adds original ordered rows and replays newer writes atomically without clearing unrelated cache", () => {
		const { reconciler, sink, observer } = setup();
		const cache = new Map([[ROW_C, "outside the subset"]]);
		sink.applyBatch.mockImplementation((changes) => {
			for (const change of changes) {
				if (change.op === "upsert")
					cache.set(change.row_key, change.values[0]);
				else if (change.op === "remove") cache.delete(change.row_key);
			}
		});
		reconciler.accept(start());
		reconciler.accept(
			batch([row(ROW_B, "original B"), row(ROW_A, "original A")]),
		);
		keyedPublication(
			reconciler,
			"p1",
			"1",
			"1",
			[upsert(ROW_A, "newer A")],
			["7"],
		);
		keyedPublication(
			reconciler,
			"p2",
			"1",
			"2",
			[{ op: "remove", row_key: ROW_B }],
			["7", "9"],
		);
		expect(sink.prepare).not.toHaveBeenCalled();
		expect(observer.completed).not.toHaveBeenCalled();
		sink.publishBatch.mockImplementation((delivered) => {
			expect(observer.completed).not.toHaveBeenCalled();
			expect(delivered.subset).toEqual({ subsetId: "1", rowCount: 2 });
			expect(delivered.txids).toEqual(["7", "9"]);
			expect(delivered.changes.slice(0, 2)).toEqual([
				upsert(ROW_B, "original B"),
				upsert(ROW_A, "original A"),
			]);
			expect(cache).toEqual(
				new Map([
					[ROW_C, "outside the subset"],
					[ROW_A, "newer A"],
				]),
			);
		});
		reconciler.accept(end());
		expect(sink.publishBatch).toHaveBeenCalledOnce();
		expect(sink.publishReset).not.toHaveBeenCalled();
		expect(observer.completed).toHaveBeenCalledOnce();
		expect(observer.failed).not.toHaveBeenCalled();
	});

	it("keeps an empty original count when a concurrent insert is replayed", () => {
		const { reconciler, sink, observer } = setup();
		reconciler.accept(start());
		keyedPublication(reconciler, "p1", "1", "1", [
			upsert(ROW_A, "inserted"),
		]);
		reconciler.accept(end(0));
		expect(sink.publishBatch).toHaveBeenCalledWith({
			changes: [upsert(ROW_A, "inserted")],
			txids: ["7"],
			subset: { subsetId: "1", rowCount: 0 },
		});
		expect(observer.completed).toHaveBeenCalledOnce();
	});

	it("delivers a snapshot-only empty batch and holds progress until delivery", () => {
		const { reconciler, sink, observer } = setup();
		const order: string[] = [];
		sink.publishBatch.mockImplementation(() => order.push("batch"));
		sink.applyProgress.mockImplementation(() => order.push("progress"));
		observer.completed.mockImplementation(() => order.push("completed"));
		reconciler.accept(start());
		reconciler.accept({
			type: "progress",
			mvcc: { xmin: "1", xmax: "12", xip: [] },
		});
		expect(sink.applyProgress).not.toHaveBeenCalled();
		reconciler.accept(end(0));
		expect(sink.publishBatch).toHaveBeenCalledWith({
			changes: [],
			txids: [],
			subset: { subsetId: "1", rowCount: 0 },
		});
		expect(order).toEqual(["batch", "progress", "completed"]);
	});

	it("discards a failed read's snapshot while preserving buffered live changes and its parent", () => {
		const { reconciler, sink, observer } = setup();
		reconciler.accept(start());
		reconciler.accept(batch([row(ROW_A, "discard")]));
		keyedPublication(reconciler, "p1", "1", "1", [upsert(ROW_B, "live")]);
		reconciler.accept(error());
		expect(sink.applyBatch).toHaveBeenCalledExactlyOnceWith([
			upsert(ROW_B, "live"),
		]);
		expect(observer.failed).toHaveBeenCalledWith(
			expect.objectContaining({
				code: "subset_failed",
				sqlState: "57014",
			}),
		);
		expect(observer.completed).not.toHaveBeenCalled();
		keyedPublication(reconciler, "p2", "1", "2", [
			upsert(ROW_C, "still live"),
		]);
		expect(sink.applyBatch).toHaveBeenLastCalledWith([
			upsert(ROW_C, "still live"),
		]);
	});

	it("honors cancellation before start and consumes its late terminal response", () => {
		const { reconciler, sink, observer, handle } = setup();
		const reason = new Error("application cancelled");
		handle.cancel(reason);
		reconciler.accept(start());
		reconciler.accept(batch([row(ROW_A, "discard")]));
		keyedPublication(reconciler, "p1", "1", "1", [upsert(ROW_B, "live")]);
		reconciler.accept(end());
		expect(sink.applyBatch).toHaveBeenCalledExactlyOnceWith([
			upsert(ROW_B, "live"),
		]);
		expect(observer.failed).toHaveBeenCalledExactlyOnceWith(reason);
		expect(observer.completed).not.toHaveBeenCalled();
		const next = { completed: vi.fn(), failed: vi.fn() };
		reconciler.registerSubset("9", "2", next);
		reconciler.accept(start("2", "1", "2"));
		reconciler.accept(end(0, "2"));
		expect(next.completed).toHaveBeenCalledOnce();
	});

	it("flushes live changes on cancellation and ignores the staged original rows", () => {
		const { reconciler, sink, observer, handle } = setup();
		reconciler.accept(start());
		reconciler.accept(batch([row(ROW_A, "discard")]));
		keyedPublication(reconciler, "p1", "1", "1", [upsert(ROW_B, "live")]);
		handle.cancel();
		expect(sink.applyBatch).toHaveBeenCalledExactlyOnceWith([
			upsert(ROW_B, "live"),
		]);
		reconciler.accept(error());
		expect(observer.failed).toHaveBeenCalledOnce();
		expect(observer.completed).not.toHaveBeenCalled();
	});

	it("invalidates active and queued reads at reset and ignores their old-epoch responses", () => {
		const { reconciler, sink, observer } = setup();
		const queued = { completed: vi.fn(), failed: vi.fn() };
		reconciler.registerSubset("9", "2", queued);
		reconciler.accept(start());
		reconciler.accept(batch([row(ROW_A, "old snapshot")]));
		keyedPublication(reconciler, "p1", "1", "1", [
			upsert(ROW_B, "old live"),
		]);
		resetPublication(reconciler, "reset", "2");
		reconciler.accept(batch([row(ROW_C, "late")], "1", 1));
		reconciler.accept(end(2));
		reconciler.accept(error("2"));
		expect(observer.failed).toHaveBeenCalledWith(
			expect.objectContaining({ code: "invalidated" }),
		);
		expect(queued.failed).toHaveBeenCalledOnce();
		expect(sink.applyBatch).not.toHaveBeenCalled();
		const next = { completed: vi.fn(), failed: vi.fn() };
		reconciler.registerSubset("9", "3", next);
		reconciler.accept(start("3", "2"));
		reconciler.accept(end(0, "3", "2"));
		expect(next.completed).toHaveBeenCalledOnce();
	});

	it.each([
		"completion",
		"error",
		"cancellation",
	])("settles a detached read when %s failure handling throws", (kind) => {
		const { reconciler, sink, observer, handle } = setup();
		reconciler.accept(start());
		keyedPublication(reconciler, "p1", "1", "1", [upsert(ROW_A, "held")]);
		const failure = new Error("malformed additive result");
		sink.prepare.mockImplementationOnce(() => {
			throw failure;
		});
		const run = () => {
			if (kind === "completion") reconciler.accept(end(0));
			else if (kind === "error") reconciler.accept(error());
			else handle.cancel(failure);
		};
		expect(run).toThrow(failure);
		expect(observer.failed).toHaveBeenCalledOnce();
		expect(observer.completed).not.toHaveBeenCalled();
		reconciler.deactivate("9");
		expect(observer.failed).toHaveBeenCalledOnce();
	});

	it("completes after delivery even if a listener then cancels and unsubscribes", () => {
		const { reconciler, sink, observer, handle } = setup();
		sink.publishBatch.mockImplementation(() => {
			handle.cancel();
			reconciler.deactivate("9");
		});
		reconciler.accept(start());
		reconciler.accept(end(0));
		expect(observer.completed).toHaveBeenCalledOnce();
		expect(observer.failed).not.toHaveBeenCalled();
	});

	it("allows cancellation during decoding without leaving a consumed terminal read active", () => {
		const { reconciler, sink, observer, handle } = setup();
		reconciler.accept(start());
		reconciler.accept(batch([row(ROW_A, "discard")]));
		sink.prepare.mockImplementationOnce(() => {
			handle.cancel();
			return () => {
				throw new Error("obsolete snapshot installed");
			};
		});
		reconciler.accept(end());
		expect(observer.failed).toHaveBeenCalledOnce();
		expect(observer.completed).not.toHaveBeenCalled();
		const next = { completed: vi.fn(), failed: vi.fn() };
		reconciler.registerSubset("9", "2", next);
		reconciler.accept(start("2"));
		reconciler.accept(end(0, "2"));
		expect(next.completed).toHaveBeenCalledOnce();
	});

	it.each([
		{ name: "a skipped batch", messages: [start(), batch([], "1", 1)] },
		{
			name: "a duplicate row",
			messages: [
				start(),
				batch([row(ROW_A, "first")]),
				batch([row(ROW_A, "duplicate")], "1", 1),
			],
		},
		{
			name: "wrong arity",
			messages: [start(), batch([{ row_key: ROW_A, values: [] }])],
		},
		{
			name: "a truncated result",
			messages: [start(), batch([row(ROW_A, "row")]), end(2)],
		},
		{ name: "a mismatched cut", messages: [start("1", "1", "2")] },
		{ name: "a missing start", messages: [end(0)] },
		{ name: "a future epoch", messages: [start("1", "2")] },
		{ name: "an unknown read", messages: [start("2")] },
	])("refuses $name without certifying completion", ({ messages }) => {
		const { reconciler, observer, sink } = setup();
		expect(() => {
			for (const message of messages) reconciler.accept(message);
		}).toThrow(ProtocolError);
		expect(observer.completed).not.toHaveBeenCalled();
		expect(sink.prepare).not.toHaveBeenCalled();
		expect(sink.applyBatch).not.toHaveBeenCalled();
		expect(sink.publishBatch).not.toHaveBeenCalled();
	});

	it("rejects a cut behind the installed stream without installing subset rows", () => {
		const { reconciler, sink, observer } = setup();
		keyedPublication(reconciler, "before-subset", "1", "1", [
			upsert(ROW_A, "live"),
		]);
		sink.prepare.mockClear();
		sink.applyBatch.mockClear();
		sink.publishBatch.mockClear();
		expect(() => reconciler.accept(start("1", "1", "1"))).toThrow(
			ProtocolError,
		);
		expect(observer.completed).not.toHaveBeenCalled();
		expect(sink.prepare).not.toHaveBeenCalled();
		expect(sink.applyBatch).not.toHaveBeenCalled();
		expect(sink.publishBatch).not.toHaveBeenCalled();
	});
});
