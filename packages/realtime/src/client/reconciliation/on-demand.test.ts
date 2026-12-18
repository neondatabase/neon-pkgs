import { describe, expect, it } from "vitest";

import { ProtocolError } from "../protocol/codec.js";
import { BaselineSyncPublicationReconciler } from "./reconciler.js";
import {
	baselineSyncBatch,
	baselineSyncEnd,
	baselineSyncStart,
	commit,
	completeEmptyBaselineSync,
	keyedPublication,
	keyedResults,
	ROW_A,
	ROW_B,
	resetPublication,
	target,
	upsert,
} from "./reconciler.test-helpers.js";

function setup() {
	const reconciler = new BaselineSyncPublicationReconciler();
	const demand = target();
	reconciler.add({
		liveId: "9",
		epoch: "1",
		firstSequence: "1",
		columnCount: 1,
		mode: "on-demand",
		target: demand,
	});
	return { reconciler, demand };
}

describe("on-demand publication reconciliation", () => {
	it("publishes unloaded-row upserts and removals only after commit, without a baseline", () => {
		const { reconciler, demand } = setup();
		const changes = [
			upsert(ROW_A, "changed"),
			{ op: "remove" as const, row_key: ROW_B },
		];
		reconciler.accept({ type: "open", publication_id: "p1" });
		reconciler.accept(keyedResults("p1", 0, "1", "1", changes));
		expect(demand.prepare).not.toHaveBeenCalled();
		expect(demand.publishBatch).not.toHaveBeenCalled();
		reconciler.accept(commit("p1", 1));
		expect(demand.applyBatch).toHaveBeenCalledWith(changes);
		expect(demand.publishBatch).toHaveBeenCalledWith({
			changes,
			txids: ["7"],
		});
		expect(demand.publishReset).not.toHaveBeenCalled();
		expect(demand.baselineSyncCompleted).not.toHaveBeenCalled();
	});

	it("installs both modes before publishing either target's shared transaction", () => {
		const { reconciler, demand } = setup();
		const eager = target();
		reconciler.add({
			liveId: "10",
			epoch: "1",
			firstSequence: "1",
			columnCount: 1,
			target: eager,
		});
		completeEmptyBaselineSync(reconciler, "10");
		demand.publishBatch.mockImplementation(() => {
			expect(eager.applyBatch).toHaveBeenCalledWith([
				upsert(ROW_A, "shared"),
			]);
		});
		eager.publishBatch.mockImplementation(() => {
			expect(demand.applyBatch).toHaveBeenCalledWith([
				upsert(ROW_A, "shared"),
			]);
		});
		reconciler.accept({ type: "open", publication_id: "p1" });
		reconciler.accept({
			...keyedResults("p1", 0, "1", "1", [upsert(ROW_A, "shared")]),
			targets: [
				{ live_id: "9", epoch: "1", sequence: "1" },
				{ live_id: "10", epoch: "1", sequence: "1" },
			],
		});
		reconciler.accept(commit("p1", 1));
		expect(demand.publishBatch).toHaveBeenCalledOnce();
		expect(eager.publishBatch).toHaveBeenCalledOnce();
	});

	it("resumes keyed changes in a reset epoch without waiting for replacement rows", () => {
		const { reconciler, demand } = setup();
		keyedPublication(reconciler, "p1", "1", "1", [upsert(ROW_A, "before")]);
		resetPublication(reconciler, "reset", "2");
		expect(demand.resetRequired).toHaveBeenCalledOnce();
		keyedPublication(reconciler, "p2", "2", "1", [upsert(ROW_B, "after")]);
		expect(demand.applyBatch).toHaveBeenLastCalledWith([
			upsert(ROW_B, "after"),
		]);
		expect(demand.publishBatch).toHaveBeenCalledTimes(2);
		expect(demand.publishReset).not.toHaveBeenCalled();
	});

	it.each([
		baselineSyncStart(),
		baselineSyncBatch(0, []),
		baselineSyncEnd(0),
	])("rejects $type on an on-demand target", (message) => {
		const { reconciler, demand } = setup();
		expect(() => reconciler.accept(message)).toThrow(
			/cannot receive baselines/,
		);
		expect(demand.prepare).not.toHaveBeenCalled();
		expect(demand.publishReset).not.toHaveBeenCalled();
	});

	it("rejects moves before exposing any part of their publication", () => {
		const { reconciler, demand } = setup();
		expect(() =>
			keyedPublication(reconciler, "p1", "1", "1", [
				upsert(ROW_A, "new"),
				{ op: "move", row_key: ROW_A, after_row_key: null },
			]),
		).toThrow(ProtocolError);
		expect(demand.applyBatch).not.toHaveBeenCalled();
		expect(demand.publishBatch).not.toHaveBeenCalled();
	});

	it("rejects selected-segment holes for incomplete client state", () => {
		const { reconciler, demand } = setup();
		reconciler.accept({ type: "open", publication_id: "p1" });
		expect(() =>
			reconciler.accept({
				type: "segments_pending",
				publication_id: "p1",
				index: 0,
				txids: ["7"],
				targets: [{ live_id: "9", epoch: "1", sequence: "1" }],
			}),
		).toThrow(/cannot receive segment rounds/);
		expect(demand.prepare).not.toHaveBeenCalled();
	});

	it("does not deliver late changes after local deactivation", () => {
		const { reconciler, demand } = setup();
		reconciler.deactivate("9");
		keyedPublication(reconciler, "p1", "1", "1", [upsert(ROW_A, "late")]);
		expect(demand.applyBatch).not.toHaveBeenCalled();
		expect(demand.publishBatch).not.toHaveBeenCalled();
	});
});
