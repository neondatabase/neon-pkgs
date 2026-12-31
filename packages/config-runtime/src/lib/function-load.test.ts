import type {
	FunctionLoad,
	NeonFunctionDeploymentSnapshot,
} from "@neon/config";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { deploymentPollDelay, waitForFunctionLoad } from "./function-load.js";

describe("deploymentPollDelay", () => {
	test("checks soon, then backs off to two seconds", () => {
		expect(
			[0, 1, 2, 3, 4, 10].map((attempt) =>
				deploymentPollDelay(attempt, undefined),
			),
		).toEqual([200, 400, 800, 1600, 2000, 2000]);
	});

	test("uses an override for every poll", () => {
		expect(deploymentPollDelay(0, 1)).toBe(1);
		expect(deploymentPollDelay(6, 5000)).toBe(5000);
	});
});

describe("waitForFunctionLoad", () => {
	const names = [
		"NEON_FUNCTIONS_POLL_INTERVAL_MS",
		"NEON_FUNCTIONS_POLL_TIMEOUT_MS",
	] as const;
	const previous = names.map((name) => process.env[name]);
	beforeEach(() => {
		process.env.NEON_FUNCTIONS_POLL_INTERVAL_MS = "1";
		process.env.NEON_FUNCTIONS_POLL_TIMEOUT_MS = "40";
	});
	afterEach(() => {
		names.forEach((name, index) => {
			const value = previous[index];
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		});
	});

	const loaded: FunctionLoad = { kind: "loaded" };
	const failed: FunctionLoad = { kind: "failed", error: "no key." };
	const unknown: FunctionLoad = { kind: "unknown", reason: "HTTP 403" };
	const completed = { id: 2, status: "completed" } as const;
	const rejected = {
		id: 2,
		status: "failed",
		error: "deployed bundle failed to load: no key.",
	} as const;

	/** Answers in order; the last one repeats. */
	const wait = async (
		loads: FunctionLoad[],
		reads: (NeonFunctionDeploymentSnapshot | undefined)[],
	) => {
		let asked = 0;
		let read = 0;
		const outcome = await waitForFunctionLoad({
			deploymentId: 2,
			load: async () => loads[Math.min(asked++, loads.length - 1)],
			readDeployment: async () =>
				reads[Math.min(read++, reads.length - 1)],
		});
		return { outcome, asked, read };
	};

	test("returns after one answer when the function loads", async () => {
		expect(await wait([loaded], [completed])).toEqual({
			outcome: loaded,
			asked: 1,
			read: 1,
		});
	});

	test("waits for Neon's verdict when the function doesn't load", async () => {
		const { outcome, asked } = await wait(
			[failed],
			[completed, undefined, completed, rejected],
		);

		expect(outcome).toEqual({ kind: "failed", error: rejected.error });
		expect(asked).toBe(1);
	});

	test("takes a second failure without a verdict for the result", async () => {
		const { outcome, asked } = await wait([failed], [completed]);

		expect(outcome).toEqual({
			kind: "failed",
			error: "deployed bundle failed to load: no key. Requests still go to this deployment and fail.",
		});
		expect(asked).toBe(2);
	});

	test("takes back a failure that the second answer doesn't repeat", async () => {
		expect((await wait([failed, loaded], [completed])).outcome).toEqual(
			loaded,
		);
	});

	test("doesn't take the answer of the previous deployment for this one", async () => {
		expect((await wait([loaded], [rejected])).outcome).toEqual({
			kind: "failed",
			error: rejected.error,
		});
	});

	test("stays unknown when nothing answers for the function", async () => {
		expect((await wait([unknown], [completed])).outcome).toEqual({
			kind: "unknown",
			reason: "HTTP 403. Call it to find out",
		});
	});

	test.each([
		[loaded, [{ id: 3, status: "building" }]],
		[failed, [completed, { id: 3, status: "completed" }]],
	] as const)("doesn't know about a deployment that was replaced", async (load, reads) => {
		expect((await wait([load], [...reads])).outcome).toEqual({
			kind: "unknown",
			reason: "deployment 3 replaced it",
		});
	});

	test.each([
		undefined,
		{ id: 1, status: "completed" } as const,
	])("doesn't trust a late answer without the status", async (read) => {
		expect((await wait([failed, loaded], [read])).outcome).toEqual({
			kind: "unknown",
			reason: "its status could not be read",
		});
	});

	test("keeps the reason of the answer when Neon's verdict has none", async () => {
		expect(
			(await wait([failed], [completed, { id: 2, status: "failed" }]))
				.outcome,
		).toEqual({
			kind: "failed",
			error: "deployed bundle failed to load: no key.",
		});
	});
});
