import { afterEach, describe, expect, it, vi } from "vitest";
import { createNeonS3CredentialProvider } from "./s3-credentials.js";

function reply(key = "key", serverNow = Date.now(), lifetime = 300_000) {
	return Response.json(
		{
			access_key_id: key,
			secret_access_key: "secret",
			expires_at: new Date(serverNow + lifetime).toISOString(),
		},
		{ headers: { Date: new Date(serverNow).toUTCString() } },
	);
}
afterEach(() => {
	vi.useRealTimers();
});

describe("Neon S3 credential provider", () => {
	it("bounds stalled token acquisition without stranding shared refreshes", async () => {
		vi.useFakeTimers();
		let completeStalled: (token: string) => void = () => {};
		const getToken = vi
			.fn()
			.mockImplementationOnce(
				() =>
					new Promise<string>((resolve) => {
						completeStalled = resolve;
					}),
			)
			.mockResolvedValueOnce("fresh-token");
		const fetch = vi
			.fn<typeof globalThis.fetch>()
			.mockImplementation(async () => reply("fresh-key"));
		const provider = createNeonS3CredentialProvider({
			endpoint: "https://br.storage.example",
			getToken,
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
		expect((await provider()).accessKeyId).toBe("fresh-key");
		completeStalled("late-token");
		await Promise.resolve();
		expect((await provider()).accessKeyId).toBe("fresh-key");
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(getToken).toHaveBeenCalledTimes(2);
	});

	it("exchanges a resource token and returns ordinary AWS SDK credentials with expiration", async () => {
		const fetch = vi
			.fn<typeof globalThis.fetch>()
			.mockResolvedValue(reply());
		const provider = createNeonS3CredentialProvider({
			endpoint: "https://br-one.storage.example",
			getToken: async () => "resource-token",
			fetch,
		});
		const results = await Promise.all([provider(), provider()]);
		expect(results[0]).toMatchObject({
			accessKeyId: "key",
			secretAccessKey: "secret",
			expiration: expect.any(Date),
		});
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(String(fetch.mock.calls[0]?.[0])).toBe(
			"https://br-one.storage.example/.neon/oidc/credentials",
		);
		expect(fetch.mock.calls[0]?.[1]).toMatchObject({
			method: "POST",
			cache: "no-store",
			redirect: "error",
			headers: { Authorization: "Bearer resource-token" },
		});
	});

	it.each([
		-60_000, 60_000,
	])("refreshes on time with %ims client clock skew", async (clockSkew) => {
		vi.useFakeTimers();
		vi.setSystemTime(Date.UTC(2026, 0, 1) + clockSkew);
		let exchanges = 0;
		const provider = createNeonS3CredentialProvider({
			endpoint: "https://br.storage.example",
			getToken: async () => "token",
			fetch: vi
				.fn()
				.mockImplementation(async () =>
					reply(`key-${++exchanges}`, Date.now() - clockSkew, 60_000),
				),
		});
		const first = await provider();
		expect(first.expiration.getTime()).toBe(Date.now() + 59_000);
		expect(first.accessKeyId).toBe("key-1");
		vi.advanceTimersByTime(54_000);
		expect((await provider()).accessKeyId).toBe("key-2");
	});

	it.each([
		undefined,
		"invalid date",
	])("rejects an unavailable server clock: %s", async (date) => {
		const response = reply();
		if (date === undefined) response.headers.delete("Date");
		else response.headers.set("Date", date);
		const provider = createNeonS3CredentialProvider({
			endpoint: "https://br.storage.example",
			getToken: async () => "token",
			fetch: vi.fn().mockResolvedValue(response),
		});
		await expect(provider()).rejects.toThrow(
			"Invalid Neon Storage credential expiration",
		);
	});

	it("refreshes both token and credentials before expiration", async () => {
		vi.useFakeTimers();
		const fetch = vi
			.fn<typeof globalThis.fetch>()
			.mockImplementation(async () =>
				reply(`key-${fetch.mock.calls.length}`),
			);
		let tokens = 0;
		const provider = createNeonS3CredentialProvider({
			endpoint: "https://br.storage.example",
			getToken: async () => `token-${++tokens}`,
			fetch,
		});
		expect((await provider()).accessKeyId).toBe("key-1");
		vi.advanceTimersByTime(270_000);
		expect((await provider()).accessKeyId).toBe("key-2");
		expect(fetch.mock.calls[1]?.[1]?.headers).toMatchObject({
			Authorization: "Bearer token-2",
		});
	});

	it.each([
		{ lifetime: 60_000, expiration: 59_000, refreshAfter: 53_100 },
		{ lifetime: 3_600_000, expiration: 300_000, refreshAfter: 270_000 },
	])("bounds a $lifetime-ms lifetime and retains credentials until refresh", async ({
		lifetime,
		expiration,
		refreshAfter,
	}) => {
		vi.useFakeTimers();
		vi.setSystemTime(Date.UTC(2026, 0, 1));
		const started = Date.now();
		const fetch = vi
			.fn<typeof globalThis.fetch>()
			.mockImplementation(async () =>
				reply(`key-${fetch.mock.calls.length}`, Date.now(), lifetime),
			);
		const provider = createNeonS3CredentialProvider({
			endpoint: "https://br.storage.example",
			getToken: async () => "token",
			fetch,
		});
		const first = await provider();
		expect(first.expiration.getTime()).toBe(started + expiration);
		vi.advanceTimersByTime(refreshAfter - 1);
		expect((await provider()).accessKeyId).toBe("key-1");
		expect(fetch).toHaveBeenCalledTimes(1);
		vi.advanceTimersByTime(1);
		expect((await provider()).accessKeyId).toBe("key-2");
		expect(fetch).toHaveBeenCalledTimes(2);
	});

	it.each([
		false,
		true,
	])("cancels error bodies while preserving the status error (cancel rejects: %s)", async (cancelRejects) => {
		const cancel = cancelRejects
			? vi.fn().mockRejectedValue(new Error("private transport details"))
			: vi.fn().mockResolvedValue(undefined);
		const provider = createNeonS3CredentialProvider({
			endpoint: "https://br.storage.example",
			getToken: async () => "token",
			fetch: vi.fn().mockResolvedValue(
				new Response(new ReadableStream({ cancel }), {
					status: 503,
				}),
			),
		});
		await expect(provider()).rejects.toThrow(
			"Neon Storage credential exchange failed (503)",
		);
		expect(cancel).toHaveBeenCalledTimes(1);
	});

	it("retries exchange failures without falling back to expired credentials", async () => {
		vi.useFakeTimers();
		const fetch = vi
			.fn<typeof globalThis.fetch>()
			.mockImplementationOnce(async () => reply("old"))
			.mockResolvedValueOnce(new Response("sensitive", { status: 503 }))
			.mockImplementationOnce(async () => reply("new"));
		const provider = createNeonS3CredentialProvider({
			endpoint: "https://br.storage.example",
			getToken: async () => "token",
			fetch,
		});
		await provider();
		vi.advanceTimersByTime(301_000);
		await expect(provider()).rejects.toThrow(
			"Neon Storage credential exchange failed (503)",
		);
		expect((await provider()).accessKeyId).toBe("new");
	});

	it("does not let a consumer mutate cached credentials", async () => {
		const provider = createNeonS3CredentialProvider({
			endpoint: "https://br.storage.example",
			getToken: async () => "token",
			fetch: vi.fn().mockImplementation(async () => reply()),
		});
		const one = await provider();
		one.accessKeyId = "other";
		one.expiration.setFullYear(2050);
		const two = await provider();
		expect(two.accessKeyId).toBe("key");
		expect(two.expiration.getFullYear()).not.toBe(2050);
	});

	it.each([
		"http://storage.example",
		"https://user:password@storage.example",
		"https://storage.example/path",
		"https://storage.example?x=1",
	])("rejects unsafe endpoints: %s", (endpoint) => {
		expect(() =>
			createNeonS3CredentialProvider({
				endpoint,
				getToken: async () => "token",
			}),
		).toThrow("HTTPS Neon Storage origin");
	});

	it.each([
		[{}, "Invalid Neon Storage credential exchange response"],
		[
			{
				access_key_id: "key",
				secret_access_key: "secret",
				expires_at: "yesterday",
			},
			"Invalid Neon Storage credential expiration",
		],
		[
			{
				access_key_id: "key",
				secret_access_key: "secret",
				expires_at: new Date(0).toISOString(),
			},
			"Invalid Neon Storage credential expiration",
		],
	])("rejects malformed/expired exchange responses: %j", async (data, error) => {
		const provider = createNeonS3CredentialProvider({
			endpoint: "https://br.storage.example",
			getToken: async () => "token",
			fetch: vi.fn().mockResolvedValue(
				Response.json(data, {
					headers: { Date: new Date().toUTCString() },
				}),
			),
		});
		await expect(provider()).rejects.toThrow(error);
	});
});
