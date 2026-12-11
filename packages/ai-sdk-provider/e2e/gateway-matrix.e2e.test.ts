import {
	generateObject,
	generateText,
	stepCountIs,
	streamText,
	tool,
} from "ai";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createNeon, neon } from "../src/index.js";
import {
	assertGatewayEnv,
	expectNoHardFailureWarnings,
	fetchServedModelIds,
	MATRIX_MODELS,
	type MatrixFamily,
	maxTokensFor,
	REASONING_EFFORT_FAMILIES,
	withRateLimitRetry,
} from "./helpers.js";

const PROMPT = "Reply with exactly three words.";
const SYSTEM = "You are a terse assistant. Never use more than three words.";

const summarySchema = z.object({
	topic: z.string(),
	wordCount: z.number(),
});

const weatherTool = tool({
	description: "Return the current temperature for a city in Fahrenheit.",
	inputSchema: z.object({ city: z.string() }),
	execute: async ({ city }) => ({ city, tempF: 72 }),
});

/**
 * Families where structured output is expected to work end-to-end.
 *
 * Gemini is excluded: on the unified endpoint it answers `generateObject` with
 * prose the SDK cannot parse into the schema ("No object generated"), measured
 * on both `gemini-3-flash` and `gemini-3-5-flash`.
 */
const STRUCTURED_FAMILIES = new Set<MatrixFamily>([
	"anthropic",
	"openai",
	"codex",
	"meta",
	"alibaba",
]);

/**
 * Families where multi-step tool calling is exercised.
 *
 * OpenAI and Codex matter most here: their Responses tool loop is the one that
 * breaks if the SDK ever replays reasoning as an `item_reference` the stateless
 * gateway cannot resolve, which the gateway answers with a 502.
 *
 * Gemini is excluded: the tool round trip 400s on the replay leg, since the AI
 * SDK does not echo back the `thoughtSignature` Gemini expects.
 */
const TOOL_FAMILIES = new Set<MatrixFamily>([
	"anthropic",
	"openai",
	"codex",
	"meta",
	"alibaba",
]);

function modelOptions(family: MatrixFamily) {
	const maxOutputTokens = maxTokensFor(family);
	if (!REASONING_EFFORT_FAMILIES.has(family)) {
		return { maxOutputTokens };
	}
	return {
		maxOutputTokens,
		providerOptions: {
			openai: { reasoningEffort: "low" as const },
		},
	};
}

function formatDiagnostic(fields: {
	finishReason: string;
	rawFinishReason: string | undefined;
	text: string;
	rawUsage: unknown;
	requestId: string | undefined;
}): string {
	return [
		`finishReason=${fields.finishReason}`,
		`rawFinishReason=${JSON.stringify(fields.rawFinishReason)}`,
		`text=${JSON.stringify(fields.text)}`,
		`usage=${JSON.stringify(fields.rawUsage)}`,
		`requestId=${fields.requestId ?? "none"}`,
	].join(" ");
}

assertGatewayEnv();

const served = await fetchServedModelIds();

describe("e2e — Neon AI Gateway capability matrix", () => {
	it("serves every model the matrix pins", () => {
		const missing = Object.entries(MATRIX_MODELS)
			.filter(([, modelId]) => !served.has(modelId))
			.map(([family, modelId]) => `${family} (${modelId})`);
		expect(
			missing,
			`The gateway no longer serves ${missing.length} of the ${
				Object.keys(MATRIX_MODELS).length
			} pinned models, so those families' cases below skipped and proved nothing. ` +
				"Pick a replacement id per family in e2e/helpers.ts, or restore the account's access.",
		).toEqual([]);
	});

	describe.each(
		Object.entries(MATRIX_MODELS) as Array<[MatrixFamily, string]>,
	)("%s (%s)", (family, modelId) => {
		const servesModel = served.has(modelId);

		it.skipIf(!servesModel)(
			"generateText",
			async () => {
				const result = await withRateLimitRetry(() =>
					generateText({
						model: neon(modelId),
						prompt: PROMPT,
						...modelOptions(family),
					}),
				);
				expect(result.text.trim().length).toBeGreaterThan(0);
				expectNoHardFailureWarnings(result.warnings);
			},
			180_000,
		);

		it.skipIf(!servesModel)(
			"generateText with system prompt",
			async () => {
				const result = await withRateLimitRetry(() =>
					generateText({
						model: neon(modelId),
						system: SYSTEM,
						prompt: "Say hello.",
						...modelOptions(family),
					}),
				);
				expect(result.text.trim().length).toBeGreaterThan(0);
				expectNoHardFailureWarnings(result.warnings);
			},
			180_000,
		);

		it.skipIf(!servesModel)(
			"streamText",
			async () => {
				const text = await withRateLimitRetry(async () => {
					const result = streamText({
						model: neon(modelId),
						prompt: PROMPT,
						...modelOptions(family),
					});
					let collected = "";
					for await (const part of result.textStream) {
						collected += part;
					}
					return collected;
				});
				expect(text.trim().length).toBeGreaterThan(0);
			},
			180_000,
		);

		it.skipIf(!servesModel || !STRUCTURED_FAMILIES.has(family))(
			"generateObject",
			async () => {
				const result = await withRateLimitRetry(() =>
					generateObject({
						model: neon(modelId),
						schema: summarySchema,
						prompt: 'Summarize "serverless postgres" in the schema.',
						...modelOptions(family),
					}),
				);
				expect(result.object.topic.length).toBeGreaterThan(0);
				expect(result.object.wordCount).toBeGreaterThan(0);
				expectNoHardFailureWarnings(result.warnings);
			},
			180_000,
		);

		it.skipIf(!servesModel || !TOOL_FAMILIES.has(family))(
			"tool calling (generateText + stepCountIs)",
			async () => {
				const result = await withRateLimitRetry(() =>
					generateText({
						model: neon(modelId),
						prompt: "What is the temperature in Paris? Use the weather tool.",
						tools: { weather: weatherTool },
						stopWhen: stepCountIs(5),
						...modelOptions(family),
					}),
				);
				expect(result.text.trim().length).toBeGreaterThan(0);
				// A tool call plus a follow-up step, not one step that happened
				// to answer. The follow-up is the leg that carries prior
				// reasoning back to the gateway, so anything less would pass
				// while the multi-turn path is broken.
				expect(
					result.steps.flatMap((step) => step.toolCalls).length,
				).toBeGreaterThanOrEqual(1);
				expect(result.steps.length).toBeGreaterThanOrEqual(2);
			},
			180_000,
		);
	});

	describe("OpenAI Responses — multi-step tool loop over streamText", () => {
		// The stored-item 502 struck the second step of a loop, and
		// `doStream` applies the request defaults on its own path, so the
		// generateText cases above would not catch a regression there.
		it.skipIf(!served.has(MATRIX_MODELS.openai))(
			"gets past the step that carries reasoning back",
			async () => {
				const { steps, text } = await withRateLimitRetry(async () => {
					const result = streamText({
						model: neon(MATRIX_MODELS.openai),
						prompt: "What is the temperature in Paris? Use the weather tool.",
						tools: { weather: weatherTool },
						stopWhen: stepCountIs(5),
						...modelOptions("openai"),
					});
					await result.consumeStream();
					return {
						steps: await result.steps,
						text: await result.text,
					};
				});
				expect(
					steps.flatMap((step) => step.toolCalls).length,
				).toBeGreaterThanOrEqual(1);
				expect(steps.length).toBeGreaterThanOrEqual(2);
				expect(text).not.toBe("");
			},
			180_000,
		);
	});

	describe("OpenAI Responses — imageGeneration tool", () => {
		it("streamText with neon.tools.imageGeneration returns JPEG", async () => {
			const gotImage = await withRateLimitRetry(async () => {
				const result = streamText({
					model: neon(MATRIX_MODELS.openai),
					prompt: "Generate a simple red circle on a white background.",
					tools: {
						image_generation: neon.tools.imageGeneration({
							outputFormat: "jpeg",
							quality: "low",
							outputCompression: 30,
							size: "1024x1024",
						}),
					},
					...modelOptions("openai"),
				});

				let found = false;
				for await (const part of result.fullStream) {
					if (
						part.type === "tool-result" &&
						part.toolName === "image_generation" &&
						typeof part.output === "object" &&
						part.output !== null &&
						"result" in part.output &&
						typeof part.output.result === "string" &&
						part.output.result.length > 1000
					) {
						found = true;
					}
				}
				return found;
			});
			expect(gotImage).toBe(true);
		}, 180_000);
	});

	describe("Gemini image model — image output on chat completions", () => {
		const IMAGE_MODEL = "gemini-3-1-flash-image";
		const IMAGE_PROMPT =
			"Generate an image of a red circle on a white background.";
		const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47];

		interface ImageOutcome {
			files: ReadonlyArray<{ mediaType: string; uint8Array: Uint8Array }>;
			text: string;
			finishReason: string;
			rawFinishReason: string | undefined;
			outputTokens: number | undefined;
			rawUsage: unknown;
			requestId: string | undefined;
		}

		// gemini-3-1-flash-image intermittently ends a 200 response with
		// finishReason "other", zero completion tokens, and neither text nor
		// an image (spending only reasoning tokens). Retry once only on that
		// exact empty upstream completion so a broken image parser (where
		// finishReason is "stop" and outputTokens > 0) still fails immediately.
		const isEmptyUpstreamImageCompletion = (outcome: ImageOutcome) =>
			outcome.files.length === 0 &&
			outcome.text.length === 0 &&
			outcome.finishReason === "other" &&
			(outcome.outputTokens ?? 0) === 0;

		const runWithEmptyImageRetry = async (
			run: () => Promise<ImageOutcome>,
		): Promise<ImageOutcome> => {
			const first = await withRateLimitRetry(run);
			if (!isEmptyUpstreamImageCompletion(first)) {
				return first;
			}
			console.warn(
				`${IMAGE_MODEL} returned an empty upstream completion (${formatDiagnostic(first)}); retrying once`,
			);
			return withRateLimitRetry(run);
		};

		it("generateText returns the image in result.files", async () => {
			const outcome = await runWithEmptyImageRetry(async () => {
				const result = await generateText({
					model: neon(IMAGE_MODEL),
					prompt: IMAGE_PROMPT,
				});
				return {
					files: result.files,
					text: result.text,
					finishReason: result.finishReason,
					rawFinishReason: result.rawFinishReason,
					outputTokens: result.usage.outputTokens,
					rawUsage: result.usage.raw,
					requestId: result.response.headers?.["x-request-id"],
				};
			});
			expect(outcome.files, formatDiagnostic(outcome)).toHaveLength(1);
			expect(outcome.files[0].mediaType).toBe("image/png");
			expect([...outcome.files[0].uint8Array.subarray(0, 4)]).toEqual(
				PNG_MAGIC,
			);
		}, 180_000);

		it("streamText emits the image as a file part", async () => {
			const outcome = await runWithEmptyImageRetry(async () => {
				const result = streamText({
					model: neon(IMAGE_MODEL),
					prompt: IMAGE_PROMPT,
				});
				const streamed = [];
				for await (const part of result.fullStream) {
					if (part.type === "file") streamed.push(part.file);
				}
				expect(await result.files).toHaveLength(streamed.length);
				const usage = await result.usage;
				return {
					files: streamed,
					text: await result.text,
					finishReason: await result.finishReason,
					rawFinishReason: await result.rawFinishReason,
					outputTokens: usage.outputTokens,
					rawUsage: usage.raw,
					requestId: (await result.response).headers?.[
						"x-request-id"
					],
				};
			});
			expect(outcome.files, formatDiagnostic(outcome)).toHaveLength(1);
			expect(outcome.files[0].mediaType).toBe("image/png");
			expect([...outcome.files[0].uint8Array.subarray(0, 4)]).toEqual(
				PNG_MAGIC,
			);
		}, 180_000);
	});

	// Every one of these returns 400 if the provider forwards the parameter,
	// so the capability table is the only thing keeping the call alive. A
	// unit test proves the table says the right thing; only a live call
	// proves the table still matches the gateway.
	describe("sampling parameters the gateway rejects per model", () => {
		it.each([
			{
				model: "kimi-k3",
				dropped: ["frequencyPenalty", "presencePenalty"],
			},
			{
				model: "gemini-3-5-flash-lite",
				dropped: ["frequencyPenalty", "presencePenalty"],
			},
			{
				model: "gemini-3-6-flash",
				dropped: [
					"temperature",
					"topP",
					"frequencyPenalty",
					"presencePenalty",
				],
			},
		])("$model answers instead of 400ing, and reports what was dropped", async ({
			model,
			dropped,
		}) => {
			const result = await withRateLimitRetry(() =>
				generateText({
					model: neon(model),
					prompt: "Reply with exactly three words.",
					maxOutputTokens: 512,
					temperature: 0.2,
					topP: 0.9,
					frequencyPenalty: 0.5,
					presencePenalty: 0.5,
				}),
			);

			expect(result.text.trim().length).toBeGreaterThan(0);
			const reported = (result.warnings ?? [])
				.map((w) => ("feature" in w ? w.feature : undefined))
				.filter(Boolean);
			expect(new Set(reported)).toEqual(new Set(dropped));
		}, 180_000);

		// The older Gemini models still take penalties. If this starts
		// failing, the restriction has spread and the id list needs widening
		// rather than the assertion loosening.
		it("still sends penalties to the Gemini models that accept them", async () => {
			const result = await withRateLimitRetry(() =>
				generateText({
					model: neon("gemini-3-flash"),
					prompt: "Reply with exactly three words.",
					maxOutputTokens: 512,
					frequencyPenalty: 0.5,
				}),
			);

			expect(result.text.trim().length).toBeGreaterThan(0);
			expect(result.warnings ?? []).toEqual([]);
		}, 180_000);
	});

	// The provider used to drop reasoningEffort on Gemini and tell the caller
	// the model did not take it. The gateway maps it onto Gemini's thinking
	// config, so that cost people control over spend they were billed for
	// either way. Asserted live because the claim was about the gateway.
	describe("reasoningEffort on Gemini", () => {
		it("changes how much the model reasons", async () => {
			// gemini-3-6-flash answers `minimal` with a 400 ("Thinking level is
			// unsupported: THINKING_LEVEL_MINIMAL"), so the low end is `low`.
			const reason = async (effort: "low" | "high") => {
				const result = await withRateLimitRetry(() =>
					generateText({
						model: neon("gemini-3-6-flash"),
						prompt: "A farmer has 17 sheep. All but 9 run away. How many remain? Think it through.",
						maxOutputTokens: 900,
						providerOptions: { neon: { reasoningEffort: effort } },
					}),
				);
				expect(result.warnings ?? []).toEqual([]);
				const body = result.response.body as
					| { usage?: unknown }
					| undefined;
				return {
					tokens:
						result.usage.outputTokenDetails.reasoningTokens ?? 0,
					// The failure is intermittent and hasn't reproduced outside CI, so the
					// message carries what the gateway team needs to trace the call.
					trace: `request id ${result.response.headers?.["x-request-id"]}, usage ${JSON.stringify(body?.usage)}`,
				};
			};

			const low = await reason("low");
			const high = await reason("high");
			expect(
				high.tokens,
				`low: ${low.tokens} (${low.trace}); high: ${high.trace}`,
			).toBeGreaterThan(low.tokens);
		}, 240_000);
	});

	describe("array content normalization on the chat route", () => {
		// gemini-3-pro-image returns array `content` (`reasoning` + `text`) on
		// both non-streaming and streaming `/v1/chat/completions` responses.
		// Its reasoning tokens need headroom under the output cap.
		const ARRAY_CONTENT_MODEL = "gemini-3-pro-image";
		const ARRAY_CONTENT_PROMPT =
			"Reply with exactly three words of plain text. Do not generate an image.";

		it("generateText works and does not throw on the array shape", async () => {
			let rawContent: unknown;
			const recording = createNeon({
				fetch: async (input, init) => {
					const response = await fetch(input, init);
					if (response.ok) {
						const body = (await response.clone().json()) as {
							choices?: Array<{
								message?: { content?: unknown };
							}>;
						};
						rawContent = body.choices?.[0]?.message?.content;
					}
					return response;
				},
			});
			const result = await withRateLimitRetry(() => {
				rawContent = undefined;
				return generateText({
					model: recording(ARRAY_CONTENT_MODEL),
					prompt: ARRAY_CONTENT_PROMPT,
					maxOutputTokens: 4096,
				});
			});
			expect(
				Array.isArray(rawContent),
				`${ARRAY_CONTENT_MODEL} returned non-array content (${typeof rawContent}); pick another model that still returns array content or retire the normalizer`,
			).toBe(true);
			expect(
				result.text.trim().length,
				formatDiagnostic({
					finishReason: result.finishReason,
					rawFinishReason: result.rawFinishReason,
					text: result.text,
					rawUsage: result.usage.raw,
					requestId: result.response.headers?.["x-request-id"],
				}),
			).toBeGreaterThan(0);
		}, 180_000);

		it("streamText returns text", async () => {
			let rawStreamPromise: Promise<string> | undefined;
			const recording = createNeon({
				fetch: async (input, init) => {
					const response = await fetch(input, init);
					if (response.ok) {
						rawStreamPromise = response.clone().text();
					}
					return response;
				},
			});
			const outcome = await withRateLimitRetry(async () => {
				rawStreamPromise = undefined;
				const result = streamText({
					model: recording(ARRAY_CONTENT_MODEL),
					prompt: ARRAY_CONTENT_PROMPT,
					maxOutputTokens: 4096,
				});
				let collected = "";
				for await (const part of result.textStream) {
					collected += part;
				}
				const rawSse = (await rawStreamPromise) ?? "";
				const sawArrayDelta = rawSse.split(/\r?\n/).some((line) => {
					if (!line.startsWith("data:")) return false;
					const payload = line.slice(5).trim();
					if (!payload || payload === "[DONE]") return false;
					const parsed = JSON.parse(payload) as {
						choices?: Array<{ delta?: { content?: unknown } }>;
					};
					return Array.isArray(parsed.choices?.[0]?.delta?.content);
				});
				const usage = await result.usage;
				return {
					sawArrayDelta,
					text: collected,
					finishReason: await result.finishReason,
					rawFinishReason: await result.rawFinishReason,
					rawUsage: usage.raw,
					requestId: (await result.response).headers?.[
						"x-request-id"
					],
				};
			});
			expect(
				outcome.sawArrayDelta,
				`${ARRAY_CONTENT_MODEL} stream returned no array delta.content frames; pick another model that still returns array content or retire the normalizer`,
			).toBe(true);
			expect(
				outcome.text.trim().length,
				formatDiagnostic(outcome),
			).toBeGreaterThan(0);
		}, 180_000);
	});
});
