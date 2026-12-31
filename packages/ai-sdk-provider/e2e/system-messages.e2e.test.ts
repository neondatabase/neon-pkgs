import { generateText, type ModelMessage, streamText } from "ai";
import { describe, expect, it } from "vitest";
import { createNeon } from "../src/index.js";
import {
	assertGatewayEnv,
	MATRIX_MODELS,
	maxTokensFor,
	withRateLimitRetry,
} from "./helpers.js";

// Gemini on Chat Completions rejects a second system message with a 400.
assertGatewayEnv();

const messages: ModelMessage[] = [
	{ role: "user", content: "What is the capital of France?" },
	{ role: "assistant", content: "paris" },
	{ role: "system", content: "Answer in lowercase." },
	{ role: "user", content: "What is the capital of Italy?" },
];

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function recordingProvider() {
	const systemCounts: number[] = [];
	const provider = createNeon({
		fetch: async (input, init) => {
			const body: unknown =
				typeof init?.body === "string"
					? JSON.parse(init.body)
					: undefined;
			if (isRecord(body) && Array.isArray(body.messages)) {
				systemCounts.push(
					body.messages.filter(
						(m) => isRecord(m) && m.role === "system",
					).length,
				);
			}
			return fetch(input, init);
		},
	});
	return { provider, systemCounts };
}

/** Rate-limit retries send the same request again, so every attempt must match. */
function expectSystemCount(systemCounts: number[], expected: number) {
	expect(systemCounts.length).toBeGreaterThan(0);
	expect(systemCounts).toEqual(systemCounts.map(() => expected));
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

		expectSystemCount(systemCounts, 1);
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

		expectSystemCount(systemCounts, 1);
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

		expectSystemCount(systemCounts, 2);
		expect(text.toLowerCase()).toContain("rome");
	});
});
