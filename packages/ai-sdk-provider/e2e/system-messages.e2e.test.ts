import { generateText, type ModelMessage, streamText } from "ai";
import { describe, expect, it } from "vitest";
import { createNeon } from "../src/index.js";
import {
	assertGatewayEnv,
	MATRIX_MODELS,
	maxTokensFor,
	withRateLimitRetry,
} from "./helpers.js";

/**
 * Gemini on the Chat Completions route answers a second system message with
 * `400 Gemini models only support one system prompt.`, whether or not the two
 * are adjacent. The AI SDK sends the `system` option and every system entry in
 * `messages` as separate system messages, so the provider joins them for
 * Gemini. Every other family accepts several and gets them unchanged.
 */
assertGatewayEnv();

const messages: ModelMessage[] = [
	{ role: "user", content: "What is the capital of France?" },
	{ role: "assistant", content: "paris" },
	{ role: "system", content: "Answer in lowercase." },
	{ role: "user", content: "What is the capital of Italy?" },
];

function recordingProvider() {
	const systemCounts: number[] = [];
	const provider = createNeon({
		fetch: async (input, init) => {
			if (typeof init?.body === "string") {
				const body = JSON.parse(init.body) as {
					messages?: Array<{ role: string }>;
				};
				systemCounts.push(
					body.messages?.filter((m) => m.role === "system").length ??
						0,
				);
			}
			return fetch(input, init);
		},
	});
	return { provider, systemCounts };
}

describe(`e2e — several system messages on Gemini (${MATRIX_MODELS.google})`, () => {
	const modelId = MATRIX_MODELS.google;

	it("generateText sends one system message and succeeds", async () => {
		const { provider, systemCounts } = recordingProvider();
		const { text } = await withRateLimitRetry(() =>
			generateText({
				model: provider(modelId),
				system: "Answer in one word.",
				messages,
				allowSystemInMessages: true,
				maxOutputTokens: maxTokensFor("google"),
			}),
		);

		expect(systemCounts).toEqual([1]);
		expect(text.toLowerCase()).toContain("rome");
	});

	it("streamText sends one system message and succeeds", async () => {
		const { provider, systemCounts } = recordingProvider();
		const text = await withRateLimitRetry(
			async () =>
				streamText({
					model: provider(modelId),
					system: "Answer in one word.",
					messages,
					allowSystemInMessages: true,
					maxOutputTokens: maxTokensFor("google"),
				}).text,
		);

		expect(systemCounts).toEqual([1]);
		expect(text.toLowerCase()).toContain("rome");
	});
});

describe(`e2e — several system messages elsewhere on Chat Completions (${MATRIX_MODELS.meta})`, () => {
	it("still sends each system message as its own entry", async () => {
		const { provider, systemCounts } = recordingProvider();
		const { text } = await withRateLimitRetry(() =>
			generateText({
				model: provider(MATRIX_MODELS.meta),
				system: "Answer in one word.",
				messages,
				allowSystemInMessages: true,
				maxOutputTokens: maxTokensFor("meta"),
			}),
		);

		expect(systemCounts).toEqual([2]);
		expect(text.toLowerCase()).toContain("rome");
	});
});
