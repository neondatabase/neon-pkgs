import { afterEach, describe, expect, it, vi } from "vitest";
import {
	capabilityLifetime,
	readClock,
	refreshLeadMs,
} from "./capability-lifetime.js";

afterEach(() => {
	vi.useRealTimers();
});

describe("capabilityLifetime", () => {
	it("measures a refreshed capability from its request, whatever the wall clock says", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		const requestedAt = readClock();
		await vi.advanceTimersByTimeAsync(2_000);
		// The issuer's clock is far ahead of this device's.
		const lifetime = capabilityLifetime(
			{ issuedAt: 1_000_000, expiresAt: 1_060_000 },
			requestedAt,
		);
		// 60 s, less 1 s for whole-second claims, less the 2 s since the request.
		expect(lifetime?.remainingMs()).toBe(57_000);
		expect(lifetime?.lifetimeMs).toBe(60_000);
	});

	it("counts time the device slept, which the monotonic clock can miss", () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		const lifetime = capabilityLifetime({ issuedAt: 0, expiresAt: 60_000 });
		vi.setSystemTime(30_000);
		expect(lifetime?.remainingMs()).toBe(30_000);
		expect(lifetime?.reachable()).toBe(true);
		vi.setSystemTime(56_000);
		expect(lifetime?.reachable()).toBe(false);
	});

	it("is not extended by the wall clock moving backwards", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(100_000);
		const lifetime = capabilityLifetime({
			issuedAt: 100_000,
			expiresAt: 160_000,
		});
		vi.setSystemTime(40_000);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(lifetime?.remainingMs()).toBe(50_000);
	});

	it("never trusts a slow local clock beyond the full lifetime", () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		// Issued on a clock 30 s ahead of this device's.
		const lifetime = capabilityLifetime({
			issuedAt: 30_000,
			expiresAt: 90_000,
		});
		expect(lifetime?.remainingMs()).toBe(60_000);
	});

	it("falls back to the wall clock without an issue time", () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		expect(capabilityLifetime({ expiresAt: 20_000 })?.remainingMs()).toBe(
			20_000,
		);
		expect(capabilityLifetime({})).toBeUndefined();
	});

	it("keeps the lifetime recorded when the query was first seen", () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		const query = { issuedAt: 0, expiresAt: 60_000 };
		const first = capabilityLifetime(query);
		vi.setSystemTime(10_000);
		expect(capabilityLifetime(query, readClock())).toBe(first);
		expect(first?.remainingMs()).toBe(50_000);
	});
});

describe("refreshLeadMs", () => {
	it("refreshes a third of the lifetime early, but never less than 10 s", () => {
		expect(refreshLeadMs(60_000)).toBe(20_000);
		expect(refreshLeadMs(300_000)).toBe(100_000);
		expect(refreshLeadMs(15_000)).toBe(10_000);
	});
});
