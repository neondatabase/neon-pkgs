import { afterEach, describe, expect, it, vi } from "vitest";
import { CapabilityDeadline } from "./capability-lifetime.js";

afterEach(() => {
	vi.useRealTimers();
});

describe("CapabilityDeadline", () => {
	it("counts a fresh capability's lifetime from receipt when the local clock is behind", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		// Issued now on a clock 30 s ahead of this device's.
		const deadline = CapabilityDeadline.of({
			issuedAt: 30_000,
			expiresAt: 90_000,
		});
		expect(deadline.remainingMs()).toBe(60_000);
		await vi.advanceTimersByTimeAsync(56_000);
		expect(deadline.addressable()).toBe(false);
	});

	it("judges a capability received old by its expiry", () => {
		vi.useFakeTimers();
		vi.setSystemTime(110_000);
		// Server-rendered or cached: issued 50 s before the client received it.
		const deadline = CapabilityDeadline.of({
			issuedAt: 60_000,
			expiresAt: 120_000,
		});
		expect(deadline.remainingMs()).toBe(10_000);
	});

	it("does not trust a refresh request's start for a cached result", () => {
		vi.useFakeTimers();
		vi.setSystemTime(110_000);
		const requestedAt = CapabilityDeadline.requestStarted();
		const deadline = CapabilityDeadline.of(
			{ issuedAt: 60_000, expiresAt: 120_000 },
			requestedAt,
		);
		expect(deadline.remainingMs()).toBe(10_000);
		expect(deadline.refreshDueInMs()).toBeLessThan(0);
	});

	it("counts a device sleep that paused the monotonic clock", () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		const deadline = CapabilityDeadline.of({
			issuedAt: 0,
			expiresAt: 60_000,
		});
		vi.setSystemTime(56_000);
		expect(deadline.remainingMs()).toBe(4_000);
		expect(deadline.addressable()).toBe(false);
	});

	it("is not extended by setting the wall clock back", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(100_000);
		// No issuedAt: only the expiry and the two local clocks are available.
		const deadline = CapabilityDeadline.of({ expiresAt: 160_000 });
		vi.setSystemTime(40_000);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(deadline.remainingMs()).toBe(50_000);
	});

	it("never expires a query without an expiry", () => {
		expect(CapabilityDeadline.of({}).addressable()).toBe(true);
	});

	it("refreshes when a third of the lifetime remains, but at least 10 s early", () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		const refreshDue = (lifetimeMs: number) =>
			CapabilityDeadline.of({
				issuedAt: 0,
				expiresAt: lifetimeMs,
			}).refreshDueInMs();
		expect(refreshDue(60_000)).toBe(40_000);
		expect(refreshDue(300_000)).toBe(200_000);
		expect(refreshDue(15_000)).toBe(5_000);
	});
});
