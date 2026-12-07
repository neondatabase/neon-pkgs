import { generateText, streamText } from "ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	CHAT_OK,
	MESSAGES_OK,
	MESSAGES_STREAM_OK,
	RESPONSES_OK,
	startTestGateway,
} from "../../test/gateway-server.js";
import { createNeon, type NeonProvider } from "./provider.js";

afterEach(() => {
	vi.useRealTimers();
});

const cases: {
	name: string;
	body: unknown;
	call: (neon: NeonProvider) => PromiseLike<unknown>;
}[] = [
	{
		name: "chat",
		body: CHAT_OK,
		call: (neon) =>
			generateText({
				model: neon("llama-4-maverick"),
				prompt: "hi",
				maxRetries: 0,
			}),
	},
	{
		name: "responses",
		body: RESPONSES_OK,
		call: (neon) =>
			generateText({
				model: neon("gpt-5-2"),
				prompt: "hi",
				maxRetries: 0,
			}),
	},
	{
		name: "anthropic",
		body: MESSAGES_OK,
		call: (neon) =>
			generateText({
				model: neon("claude-opus-5"),
				prompt: "hi",
				maxRetries: 0,
			}),
	},
	{
		name: "embeddings",
		body: {
			data: [{ index: 0, embedding: [0.1, 0.2] }],
			usage: { prompt_tokens: 1, total_tokens: 1 },
		},
		call: (neon) =>
			neon.embeddingModel("gte-large-en").doEmbed({ values: ["hi"] }),
	},
	{
		name: "decisions",
		body: { answers: { billing: { type: "noul", noul: 0.9 } } },
		call: (neon) =>
			neon.decisionModel("typesafeai-jev-1-14-0").doDecide({
				state: [{ type: "text", text: "hi" }],
				questions: {
					billing: { type: "boolean", instructions: "Billing?" },
				},
			}),
	},
];

describe("asynchronous bearer tokens", () => {
	it("allows a token refresh whose sequential stages take more than ten seconds", async () => {
		vi.useFakeTimers();
		const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
			Response.json({
				data: [{ index: 0, embedding: [0.1, 0.2] }],
				usage: { prompt_tokens: 1, total_tokens: 1 },
			}),
		);
		const neon = createNeon({
			baseURL: "https://gateway.example",
			getToken: async () => {
				// Deployment identity acquisition followed by the resource exchange.
				await new Promise((resolve) => setTimeout(resolve, 6_000));
				await new Promise((resolve) => setTimeout(resolve, 6_000));
				return "fresh-token";
			},
			fetch,
		});
		await Promise.all([
			expect(
				neon.embeddingModel("gte-large-en").doEmbed({ values: ["hi"] }),
			).resolves.toMatchObject({ embeddings: [[0.1, 0.2]] }),
			vi.advanceTimersByTimeAsync(12_000),
		]);
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(
			new Headers(fetch.mock.calls[0]?.[1]?.headers).get("Authorization"),
		).toBe("Bearer fresh-token");
		expect(vi.getTimerCount()).toBe(0);
	});

	it("bounds a stalled callback, ignores its late result and permits another request", async () => {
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
		const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
			Response.json({
				data: [{ index: 0, embedding: [0.1, 0.2] }],
				usage: { prompt_tokens: 1, total_tokens: 1 },
			}),
		);
		const neon = createNeon({
			baseURL: "https://gateway.example",
			apiKey: "static",
			getToken,
			fetch,
		});
		const model = neon.embeddingModel("gte-large-en");
		const failed = expect(
			model.doEmbed({ values: ["hi"] }),
		).rejects.toThrow("Token acquisition timed out");
		await vi.advanceTimersByTimeAsync(30_000);
		await failed;
		expect(fetch).not.toHaveBeenCalled();
		completeStalled("late-token");
		await Promise.resolve();
		expect(fetch).not.toHaveBeenCalled();
		await model.doEmbed({ values: ["hi"] });
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(
			new Headers(fetch.mock.calls[0]?.[1]?.headers).get("Authorization"),
		).toBe("Bearer fresh-token");
		expect(vi.getTimerCount()).toBe(0);
	});

	it("stops waiting for a callback when the request is aborted", async () => {
		let enteredCallback: () => void = () => {};
		const entered = new Promise<void>((resolve) => {
			enteredCallback = resolve;
		});
		let completeStalled: (token: string) => void = () => {};
		const fetch = vi.fn();
		const neon = createNeon({
			baseURL: "https://gateway.example",
			apiKey: "static",
			getToken: () => {
				enteredCallback();
				return new Promise<string>((resolve) => {
					completeStalled = resolve;
				});
			},
			fetch,
		});
		const controller = new AbortController();
		const reason = new DOMException("Request cancelled", "AbortError");
		const failed = expect(
			neon.embeddingModel("gte-large-en").doEmbed({
				values: ["hi"],
				abortSignal: controller.signal,
			}),
		).rejects.toBe(reason);
		await entered;
		controller.abort(reason);
		await failed;
		completeStalled("late-token");
		await Promise.resolve();
		expect(fetch).not.toHaveBeenCalled();
	});

	it("does not acquire a token for an already aborted request", async () => {
		const controller = new AbortController();
		controller.abort();
		const getToken = vi.fn().mockResolvedValue("token");
		const fetch = vi.fn();
		const neon = createNeon({
			baseURL: "https://gateway.example",
			getToken,
			fetch,
		});
		await expect(
			neon.embeddingModel("gte-large-en").doEmbed({
				values: ["hi"],
				abortSignal: controller.signal,
			}),
		).rejects.toBe(controller.signal.reason);
		expect(getToken).not.toHaveBeenCalled();
		expect(fetch).not.toHaveBeenCalled();
	});

	it.each(
		cases,
	)("refreshes tokens for $name requests without a static key", async ({
		body,
		call,
	}) => {
		const gateway = await startTestGateway({ body });
		try {
			let counter = 0;
			const neon = createNeon({
				baseURL: gateway.baseURL,
				getToken: async () => `resource-token-${++counter}`,
				headers: { Authorization: "Bearer stale" },
			});
			await call(neon);
			await call(neon);
			expect(
				gateway.requests.map(
					(request) => request.headers.authorization,
				),
			).toEqual(["Bearer resource-token-1", "Bearer resource-token-2"]);
		} finally {
			await gateway.close();
		}
	});

	it("uses the callback for streaming too", async () => {
		const gateway = await startTestGateway({
			body: MESSAGES_STREAM_OK,
			contentType: "text/event-stream",
		});
		try {
			const neon = createNeon({
				baseURL: gateway.baseURL,
				getToken: async () => "stream-token",
			});
			const result = streamText({
				model: neon("claude-opus-5"),
				prompt: "hi",
				maxRetries: 0,
			});
			await result.consumeStream();
			expect(gateway.requests[0]?.headers.authorization).toBe(
				"Bearer stream-token",
			);
		} finally {
			await gateway.close();
		}
	});

	it.each([
		"",
		" padded",
		"line\nbreak",
	])("rejects an invalid callback token without using a configured key: %j", async (token) => {
		const fetch = vi.fn();
		const neon = createNeon({
			baseURL: "https://gateway.example",
			apiKey: "static",
			getToken: async () => token,
			fetch,
		});
		await expect(
			neon.embeddingModel("gte-large-en").doEmbed({ values: ["hi"] }),
		).rejects.toThrow("getToken must return");
		expect(fetch).not.toHaveBeenCalled();
	});

	it("does not fall back to a static key when token acquisition fails", async () => {
		const fetch = vi.fn();
		const neon = createNeon({
			baseURL: "https://gateway.example",
			apiKey: "static",
			getToken: async () => {
				throw new Error("identity unavailable");
			},
			fetch,
		});
		await expect(
			neon.embeddingModel("gte-large-en").doEmbed({ values: ["hi"] }),
		).rejects.toThrow("identity unavailable");
		expect(fetch).not.toHaveBeenCalled();
	});
});
