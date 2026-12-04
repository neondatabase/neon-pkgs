import {
	NeonApiError,
	NeonAuthError,
	NeonClientError,
	NeonNotFoundError,
	NeonRateLimitError,
} from "@neon/sdk";
import { describe, expect, test } from "vitest";
import { isAccessRefusal, mapWithLimit } from "./resources.js";

const deferred = () => {
	let resolve: () => void = () => {};
	let reject: (error: Error) => void = () => {};
	const promise = new Promise<void>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
};

const settle = () => new Promise((resolve) => setImmediate(resolve));

describe("mapWithLimit", () => {
	test("runs at most limit items at once and keeps input order", async () => {
		const gates = Array.from({ length: 7 }, deferred);
		const started: number[] = [];
		const result = mapWithLimit([0, 1, 2, 3, 4, 5, 6], 3, async (item) => {
			started.push(item);
			await gates[item]?.promise;
			return item * 10;
		});

		await settle();
		expect(started).toEqual([0, 1, 2]);
		gates[1]?.resolve();
		await settle();
		expect(started).toEqual([0, 1, 2, 3]);
		for (const gate of gates) gate.resolve();

		expect(await result).toEqual([0, 10, 20, 30, 40, 50, 60]);
	});

	test("starts nothing new after a failure and rejects with it", async () => {
		const gates = Array.from({ length: 6 }, deferred);
		const started: number[] = [];
		const result = mapWithLimit([0, 1, 2, 3, 4, 5], 2, async (item) => {
			started.push(item);
			await gates[item]?.promise;
			return item;
		});
		const failure = new Error("boom");

		await settle();
		gates[0]?.reject(failure);
		await expect(result).rejects.toBe(failure);
		gates[1]?.resolve();
		await settle();

		expect(started).toEqual([0, 1]);
	});

	test("returns an empty list for no items", async () => {
		expect(await mapWithLimit([], 5, async () => 1)).toEqual([]);
	});
});

describe("isAccessRefusal", () => {
	test("skips only 403 and 404 API errors", () => {
		expect(
			isAccessRefusal(new NeonApiError("forbidden", { status: 403 })),
		).toBe(true);
		expect(
			isAccessRefusal(
				new NeonNotFoundError("not found", { status: 404 }),
			),
		).toBe(true);
	});

	test("keeps server errors, rate limits, auth failures, and non-API errors", () => {
		for (const status of [400, 409, 422, 500, 502, 503]) {
			expect(
				isAccessRefusal(
					new NeonApiError(`status ${status}`, { status }),
				),
				String(status),
			).toBe(false);
		}
		expect(
			isAccessRefusal(
				new NeonRateLimitError("slow down", { status: 429 }),
			),
		).toBe(false);
		expect(
			isAccessRefusal(new NeonAuthError("unauthorized", { status: 401 })),
		).toBe(false);
		expect(isAccessRefusal(new NeonClientError("bad input"))).toBe(false);
		expect(isAccessRefusal(new Error("network"))).toBe(false);
	});
});
