import { afterEach, describe, expect, it, vi } from "vitest";
import { createVercelResourceTokenProvider } from "./resource-token.js";

function reply(token = "resource-token", expiresIn = 300) {
	return Response.json({ token, tokenType: "Bearer", expiresIn });
}

afterEach(() => {
	vi.useRealTimers();
});

describe("Vercel resource tokens", () => {
	it("defaults to the environment resource ID and binds it when the provider is created", async () => {
		vi.stubEnv("NEON_VERCEL_RESOURCE_ID", "store_from_env");
		const fetch = vi
			.fn<typeof globalThis.fetch>()
			.mockResolvedValue(reply());
		const getToken = createVercelResourceTokenProvider({
			getDeploymentToken: () => "deployment",
			fetch,
		});
		vi.stubEnv("NEON_VERCEL_RESOURCE_ID", "store_other");
		expect(await getToken()).toBe("resource-token");
		expect(fetch.mock.calls[0]?.[0]).toBe(
			"https://api.vercel.com/v1/integrations/marketplace/resources/store_from_env/token",
		);
	});

	it.each([
		undefined,
		"",
		"   ",
	])("rejects a missing or blank resource ID before acquiring credentials (env: %s)", (value) => {
		vi.stubEnv("NEON_VERCEL_RESOURCE_ID", value);
		const getDeploymentToken = vi.fn();
		const fetch = vi.fn();
		expect(() =>
			createVercelResourceTokenProvider({ getDeploymentToken, fetch }),
		).toThrow(
			"resourceId is required: pass it explicitly or set NEON_VERCEL_RESOURCE_ID",
		);
		expect(getDeploymentToken).not.toHaveBeenCalled();
		expect(fetch).not.toHaveBeenCalled();
	});

	it.each([
		"",
		"   ",
	])("rejects an explicitly blank resource ID instead of selecting the environment resource: %j", (resourceId) => {
		vi.stubEnv("NEON_VERCEL_RESOURCE_ID", "store_from_env");
		expect(() =>
			createVercelResourceTokenProvider({
				resourceId,
				getDeploymentToken: () => "deployment",
			}),
		).toThrow("resourceId is required");
	});

	it("bounds stalled identity acquisition and allows a fresh attempt", async () => {
		vi.useFakeTimers();
		let completeStalled: (token: string) => void = () => {};
		const getDeploymentToken = vi
			.fn()
			.mockImplementationOnce(
				() =>
					new Promise<string>((resolve) => {
						completeStalled = resolve;
					}),
			)
			.mockResolvedValueOnce("fresh-identity");
		const fetch = vi
			.fn<typeof globalThis.fetch>()
			.mockResolvedValue(reply("fresh-resource"));
		const provider = createVercelResourceTokenProvider({
			resourceId: "project",
			getDeploymentToken,
			fetch,
		});
		const pending = Promise.allSettled([provider(), provider()]);
		await vi.advanceTimersByTimeAsync(10_000);
		for (const result of await pending) {
			expect(result).toMatchObject({
				status: "rejected",
				reason: new Error("Token acquisition timed out"),
			});
		}
		expect(fetch).not.toHaveBeenCalled();
		expect(await provider()).toBe("fresh-resource");
		completeStalled("late-identity");
		await Promise.resolve();
		expect(await provider()).toBe("fresh-resource");
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(getDeploymentToken).toHaveBeenCalledTimes(2);
	});

	it("exchanges a deployment identity for the selected resource and caches the result", async () => {
		vi.stubEnv("NEON_VERCEL_RESOURCE_ID", "store_from_env");
		const fetch = vi
			.fn<typeof globalThis.fetch>()
			.mockResolvedValue(reply());
		const getDeploymentToken = vi
			.fn()
			.mockResolvedValue("deployment-token");
		const getToken = createVercelResourceTokenProvider({
			resourceId: "neon/project",
			getDeploymentToken,
			fetch,
		});
		expect(await Promise.all([getToken(), getToken(), getToken()])).toEqual(
			["resource-token", "resource-token", "resource-token"],
		);
		expect(await getToken()).toBe("resource-token");
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(fetch.mock.calls[0]?.[0]).toBe(
			"https://api.vercel.com/v1/integrations/marketplace/resources/neon%2Fproject/token",
		);
		expect(fetch.mock.calls[0]?.[1]).toMatchObject({
			method: "POST",
			redirect: "error",
			cache: "no-store",
			headers: {
				Authorization: "Bearer deployment-token",
				"Content-Type": "application/json",
			},
			body: "{}",
		});
		expect(getDeploymentToken).toHaveBeenCalledTimes(1);
	});

	it("refreshes both identities before expiry and deduplicates refreshes", async () => {
		vi.useFakeTimers();
		const fetch = vi
			.fn<typeof globalThis.fetch>()
			.mockResolvedValueOnce(reply("first"))
			.mockResolvedValueOnce(reply("second"));
		const getDeploymentToken = vi
			.fn()
			.mockResolvedValueOnce("deployment-1")
			.mockResolvedValueOnce("deployment-2");
		const getToken = createVercelResourceTokenProvider({
			resourceId: "project",
			getDeploymentToken,
			fetch,
		});
		expect(await getToken()).toBe("first");
		vi.advanceTimersByTime(270_000);
		expect(await Promise.all([getToken(), getToken()])).toEqual([
			"second",
			"second",
		]);
		expect(fetch.mock.calls[1]?.[1]?.headers).toMatchObject({
			Authorization: "Bearer deployment-2",
		});
	});

	it.each([
		{ expiresIn: 60, refreshAfter: 54_000 },
		{ expiresIn: 3600, refreshAfter: 270_000 },
	])("retains a $expiresIn-second token until its bounded refresh deadline", async ({
		expiresIn,
		refreshAfter,
	}) => {
		vi.useFakeTimers();
		const fetch = vi
			.fn<typeof globalThis.fetch>()
			.mockImplementation(async () =>
				reply(`token-${fetch.mock.calls.length}`, expiresIn),
			);
		const getToken = createVercelResourceTokenProvider({
			resourceId: "project",
			getDeploymentToken: () => "deployment",
			fetch,
		});
		expect(await getToken()).toBe("token-1");
		vi.advanceTimersByTime(refreshAfter - 1);
		expect(await getToken()).toBe("token-1");
		expect(fetch).toHaveBeenCalledTimes(1);
		vi.advanceTimersByTime(1);
		expect(await getToken()).toBe("token-2");
		expect(fetch).toHaveBeenCalledTimes(2);
	});

	it.each([
		false,
		true,
	])("cancels error bodies while preserving the status error (cancel rejects: %s)", async (cancelRejects) => {
		const cancel = cancelRejects
			? vi.fn().mockRejectedValue(new Error("private transport details"))
			: vi.fn().mockResolvedValue(undefined);
		const getToken = createVercelResourceTokenProvider({
			resourceId: "project",
			getDeploymentToken: () => "deployment",
			fetch: vi.fn().mockResolvedValue(
				new Response(new ReadableStream({ cancel }), {
					status: 503,
				}),
			),
		});
		await expect(getToken()).rejects.toThrow(
			"Vercel resource token request failed (503)",
		);
		expect(cancel).toHaveBeenCalledTimes(1);
	});

	it("does not return a stale token or cache refresh failures", async () => {
		vi.useFakeTimers();
		const fetch = vi
			.fn<typeof globalThis.fetch>()
			.mockResolvedValueOnce(reply("old"))
			.mockResolvedValueOnce(
				new Response("sensitive diagnostic", { status: 503 }),
			)
			.mockResolvedValueOnce(reply("new"));
		const getToken = createVercelResourceTokenProvider({
			resourceId: "project",
			getDeploymentToken: () => "deployment",
			fetch,
		});
		await getToken();
		vi.advanceTimersByTime(301_000);
		await expect(getToken()).rejects.toThrow(
			"Vercel resource token request failed (503)",
		);
		expect(await getToken()).toBe("new");
	});

	it.each([
		{},
		{ token: "", tokenType: "Bearer", expiresIn: 300 },
		{ token: "token", tokenType: "Other", expiresIn: 300 },
		{ token: "token", tokenType: "Bearer", expiresIn: -1 },
	])("rejects invalid responses: %j", async (data) => {
		const getToken = createVercelResourceTokenProvider({
			resourceId: "project",
			getDeploymentToken: () => "deployment",
			fetch: vi.fn().mockResolvedValue(Response.json(data)),
		});
		await expect(getToken()).rejects.toThrow(
			"Invalid Vercel resource token response",
		);
	});

	it("keeps different resources' caches separate", async () => {
		const fetch = vi
			.fn<typeof globalThis.fetch>()
			.mockImplementation(async (url) =>
				reply(String(url).includes("one") ? "token-1" : "token-2"),
			);
		const one = createVercelResourceTokenProvider({
			resourceId: "one",
			getDeploymentToken: () => "deployment",
			fetch,
		});
		const two = createVercelResourceTokenProvider({
			resourceId: "two",
			getDeploymentToken: () => "deployment",
			fetch,
		});
		expect(await one()).toBe("token-1");
		expect(await two()).toBe("token-2");
	});

	it("retries deployment identity acquisition failures without making a request", async () => {
		const fetch = vi
			.fn<typeof globalThis.fetch>()
			.mockResolvedValue(reply());
		const getDeploymentToken = vi
			.fn()
			.mockRejectedValueOnce(new Error("identity unavailable"))
			.mockResolvedValueOnce("deployment");
		const getToken = createVercelResourceTokenProvider({
			resourceId: "project",
			getDeploymentToken,
			fetch,
		});
		await expect(getToken()).rejects.toThrow("identity unavailable");
		expect(fetch).not.toHaveBeenCalled();
		expect(await getToken()).toBe("resource-token");
	});
});
