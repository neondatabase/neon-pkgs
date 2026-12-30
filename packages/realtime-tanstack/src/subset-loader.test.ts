import type {
	NonEmptyArray,
	SealedSubset,
	SubsetReadResult,
} from "@neon/realtime/client";
import { IR } from "@tanstack/db";
import { describe, expect, it, vi } from "vitest";

import { type SealSubsetFn, SubsetLoader } from "./subset-loader.js";

type Row = { id: number };
const grant: SealedSubset<Row> = {
	capability: "subset",
	parentQueryFingerprint: "parent",
	expiresAt: Date.now() + 60_000,
};
const result = (subsetId = "s1"): SubsetReadResult<Row> => ({
	subsetId,
	snapshot: { rowCount: 0, lastRow: null },
});

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason: unknown) => void;
	const promise = new Promise<T>((yes, no) => {
		resolve = yes;
		reject = no;
	});
	return { promise, resolve, reject };
}

function fixture() {
	const sealSubset = vi.fn<SealSubsetFn<Row>>(async () => [grant]);
	const readSubset = vi.fn(
		async (
			_grant: SealedSubset<Row>,
			_options?: { signal?: AbortSignal },
		) => result(),
	);
	const loader = new SubsetLoader({
		sealSubset,
		subscription: { readSubset },
	});
	return { loader, sealSubset, readSubset };
}

describe("TanStack subset loading lifecycle", () => {
	it("preserves a terminal subscription error for in-flight and subsequent demands", async () => {
		const { loader, sealSubset } = fixture();
		sealSubset.mockImplementation(() => new Promise(() => undefined));
		const failure = new Error("query authorization expired");
		const pending = Promise.resolve(loader.loadSubset({})).catch(
			(error: unknown) => error,
		);
		loader.close(failure);
		expect(await pending).toBe(failure);
		await expect(loader.loadSubset({})).rejects.toBe(failure);
	});
	it("starts retention with the first actual load and resets it on invalidation", async () => {
		const { loader } = fixture();
		expect(loader.retainRows).toBe(false);
		const load = loader.loadSubset({});
		expect(loader.retainRows).toBe(true);
		await load;
		loader.reset();
		expect(loader.retainRows).toBe(false);
		const cancelled = new AbortController();
		cancelled.abort();
		await expect(
			loader.loadSubset({ signal: cancelled.signal }),
		).rejects.toHaveProperty("name", "AbortError");
		expect(loader.retainRows).toBe(false);
	});

	it("passes only serialized demand to application transport, with cancellation separately", async () => {
		const { loader, sealSubset } = fixture();
		await loader.loadSubset({
			where: new IR.Func("eq", [
				new IR.PropRef(["created"]),
				new IR.Value(new Date(123)),
			]),
			refetch: true,
		});
		const request = sealSubset.mock.calls[0]?.[0];
		expect(request?.signal).toBeInstanceOf(AbortSignal);
		expect(JSON.parse(JSON.stringify(request?.demand))).toEqual({
			version: 1,
			demand: {
				where: {
					type: "func",
					name: "eq",
					args: [
						{ type: "ref", path: ["created"] },
						{ type: "val", value: { type: "date", value: 123 } },
					],
				},
			},
		});
	});

	it("completes only once establishing collection commits are queryable", async () => {
		const { loader, readSubset } = fixture();
		const visible = deferred<void>();
		readSubset.mockImplementation(async () => {
			loader.acceptCommit("s1", visible.promise);
			return result();
		});
		let done = false;
		const load = Promise.resolve(loader.loadSubset({})).then(() => {
			done = true;
		});
		await vi.waitFor(() => expect(readSubset).toHaveBeenCalledOnce());
		expect(done).toBe(false);
		visible.resolve(undefined);
		await load;
		expect(done).toBe(true);
	});

	it("waits for already accepted writes before rejecting a cancelled demand", async () => {
		const { loader, readSubset } = fixture();
		const visible = deferred<void>();
		const cancellation = new AbortController();
		readSubset.mockImplementation(async () => {
			loader.acceptCommit("s1", visible.promise);
			cancellation.abort();
			return result();
		});
		let settled = false;
		const load = Promise.resolve(
			loader.loadSubset({ signal: cancellation.signal }),
		).catch((error: unknown) => {
			settled = true;
			return error;
		});
		await vi.waitFor(() => expect(readSubset).toHaveBeenCalledOnce());
		expect(settled).toBe(false);
		visible.resolve(undefined);
		expect(await load).toHaveProperty("name", "AbortError");
	});

	it("ignores a sealer's late result after reset and permits fresh demand", async () => {
		const { loader, sealSubset, readSubset } = fixture();
		const late = deferred<NonEmptyArray<SealedSubset<Row>>>();
		sealSubset.mockImplementationOnce(() => late.promise);
		const old = Promise.resolve(loader.loadSubset({})).catch(
			(error: unknown) => error,
		);
		loader.reset();
		expect(await old).toHaveProperty("name", "AbortError");
		await loader.loadSubset({});
		late.resolve([grant]);
		await Promise.resolve();
		expect(readSubset).toHaveBeenCalledOnce();
		expect(sealSubset).toHaveBeenCalledTimes(2);
	});

	it("reuses exact completed and pending demand, while refetch bypasses both", async () => {
		const { loader, sealSubset, readSubset } = fixture();
		const first = deferred<SubsetReadResult<Row>>();
		readSubset.mockImplementationOnce(() => first.promise);
		const a = loader.loadSubset({ limit: 10 });
		const b = loader.loadSubset({ limit: 10 });
		expect(b).toBe(a);
		const fresh = loader.loadSubset({ limit: 10, refetch: true });
		await vi.waitFor(() => expect(sealSubset).toHaveBeenCalledTimes(2));
		first.resolve(result());
		await Promise.all([a, fresh]);
		expect(loader.loadSubset({ limit: 10 })).toBe(true);
		expect(readSubset).toHaveBeenCalledTimes(2);
		await loader.loadSubset({ limit: 10, refetch: true });
		expect(readSubset).toHaveBeenCalledTimes(3);
	});

	it("keeps independently cancellable demands separate", async () => {
		const { loader, sealSubset } = fixture();
		await Promise.all([
			loader.loadSubset({ signal: new AbortController().signal }),
			loader.loadSubset({ signal: new AbortController().signal }),
		]);
		expect(sealSubset).toHaveBeenCalledTimes(2);
	});

	it("cancels a queued demand promptly without letting later reads overtake the active read", async () => {
		const { loader, readSubset } = fixture();
		const active = deferred<SubsetReadResult<Row>>();
		readSubset.mockImplementationOnce(() => active.promise);
		const first = loader.loadSubset({ limit: 1 });
		await vi.waitFor(() => expect(readSubset).toHaveBeenCalledOnce());
		const cancellation = new AbortController();
		let cancelled = false;
		const queued = Promise.resolve(
			loader.loadSubset({
				limit: 2,
				signal: cancellation.signal,
			}),
		).catch((error: unknown) => {
			cancelled = true;
			return error;
		});
		// Drain sealing microtasks so this demand is waiting behind the wire read.
		await new Promise((resolve) => setTimeout(resolve, 0));
		cancellation.abort();
		const last = loader.loadSubset({ limit: 3 });
		await vi.waitFor(() => expect(cancelled).toBe(true));
		expect(await queued).toHaveProperty("name", "AbortError");
		expect(readSubset).toHaveBeenCalledOnce();
		active.resolve(result());
		await Promise.all([first, last]);
		expect(readSubset).toHaveBeenCalledTimes(2);
		await loader.loadSubset({ limit: 2 });
		expect(readSubset).toHaveBeenCalledTimes(3);
	});

	it("does not record completion after failures and does not poison the next wire read", async () => {
		const { loader, readSubset } = fixture();
		const failure = new Error("subset query failed");
		readSubset.mockRejectedValueOnce(failure);
		await expect(loader.loadSubset({})).rejects.toBe(failure);
		await loader.loadSubset({});
		expect(readSubset).toHaveBeenCalledTimes(2);
	});

	it("rejects empty grants and mismatched subset completion without marking coverage", async () => {
		const { loader, sealSubset, readSubset } = fixture();
		sealSubset.mockResolvedValueOnce(
			[] as unknown as NonEmptyArray<SealedSubset<Row>>,
		);
		await expect(loader.loadSubset({})).rejects.toThrow("nonempty");
		readSubset.mockImplementationOnce(async () => {
			loader.acceptCommit("other", true);
			return result();
		});
		await expect(loader.loadSubset({})).rejects.toThrow("does not match");
		await loader.loadSubset({});
	});

	it("stops in-flight sealing on cleanup and rejects subsequent loads", async () => {
		const { loader, sealSubset, readSubset } = fixture();
		sealSubset.mockImplementation(() => new Promise(() => undefined));
		const pending = Promise.resolve(loader.loadSubset({})).catch(
			(error: unknown) => error,
		);
		loader.close();
		expect(await pending).toHaveProperty("name", "AbortError");
		await expect(loader.loadSubset({})).rejects.toHaveProperty(
			"name",
			"AbortError",
		);
		expect(readSubset).not.toHaveBeenCalled();
	});
});
