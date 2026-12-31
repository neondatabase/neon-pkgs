import type { EmbeddingModelV3 } from "@ai-sdk/provider";
import {
	embedMany as embedManyV6,
	embed as embedV6,
	generateText as generateTextV6,
} from "ai";
import {
	experimental_decide as decide,
	embedMany as embedManyV7,
	embed as embedV7,
	generateText as generateTextV7,
	streamText as streamTextV7,
} from "ai-v7";
import { beforeAll, describe, expect, it } from "vitest";
import { createNeon, neon } from "../src/index.js";
import { NEON_EMBEDDING_MODEL_IDS } from "../src/lib/neon-embedding-options.js";
import {
	assertGatewayEnv,
	MATRIX_MODELS,
	withRateLimitRetry,
} from "./helpers.js";

const PROMPT = "Reply with exactly the single word pong.";
/**
 * The Gemini image models sometimes answer the prompt with an image, which costs 1120 output
 * tokens on top of their reasoning (up to 954 tokens observed). A cap below that sum makes
 * the gateway return finish_reason "length" with neither text nor an image.
 */
const MAX_OUTPUT_TOKENS = 4096;
const CONCURRENCY = 4;

type EmbeddingProviderOptions = { neon: { dimensions: number } };

interface Generation {
	text: string;
	hasImage: boolean;
	finishReason: string;
}

function containsImage(files: readonly { mediaType: string }[]): boolean {
	return files.some((file) => file.mediaType.startsWith("image/"));
}

interface SdkRunner {
	version: string;
	generate(modelId: string): Promise<Generation>;
	embed(
		model: EmbeddingModelV3,
		value: string,
		providerOptions?: EmbeddingProviderOptions,
	): Promise<number[]>;
	embedMany(model: EmbeddingModelV3, values: string[]): Promise<number[][]>;
}

const SDK_RUNNERS: readonly [SdkRunner, SdkRunner] = [
	{
		version: "6",
		async generate(modelId) {
			const result = await withRateLimitRetry(() =>
				generateTextV6({
					model: neon(modelId),
					prompt: PROMPT,
					maxOutputTokens: MAX_OUTPUT_TOKENS,
				}),
			);
			return {
				text: result.text,
				hasImage: containsImage(result.files),
				finishReason: result.finishReason,
			};
		},
		async embed(model, value, providerOptions) {
			const result = await withRateLimitRetry(() =>
				embedV6({ model, value, providerOptions }),
			);
			return result.embedding;
		},
		async embedMany(model, values) {
			const result = await withRateLimitRetry(() =>
				embedManyV6({ model, values }),
			);
			return result.embeddings;
		},
	},
	{
		version: "7",
		async generate(modelId) {
			const result = await withRateLimitRetry(() =>
				generateTextV7({
					model: neon(modelId),
					prompt: PROMPT,
					maxOutputTokens: MAX_OUTPUT_TOKENS,
				}),
			);
			return {
				text: result.text,
				hasImage: containsImage(result.files),
				finishReason: result.finishReason,
			};
		},
		async embed(model, value, providerOptions) {
			const result = await withRateLimitRetry(() =>
				embedV7({ model, value, providerOptions }),
			);
			return result.embedding;
		},
		async embedMany(model, values) {
			const result = await withRateLimitRetry(() =>
				embedManyV7({ model, values }),
			);
			return result.embeddings;
		},
	},
];

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

interface CurrentModels {
	chat: string[];
	/** Chat models that may answer a text prompt with an image instead of text. */
	imageOutput: string[];
	embedding: string[];
	decision: string[];
}

/** Chat models report `["text"]` (or `["text", "image"]`) here, embedding models `["embeddings"]`. */
function outputModalities(model: Record<string, unknown>): unknown[] {
	const outputs = isRecord(model.architecture)
		? model.architecture.output_modalities
		: undefined;
	if (!Array.isArray(outputs)) {
		throw new Error(
			`Unexpected /v1/models entry ${String(model.id)}: missing architecture.output_modalities`,
		);
	}
	return outputs;
}

async function fetchCurrentModels(): Promise<CurrentModels> {
	assertGatewayEnv();
	const baseURL = process.env.NEON_AI_GATEWAY_BASE_URL;
	const token = process.env.NEON_AI_GATEWAY_TOKEN;
	if (baseURL === undefined || token === undefined) {
		throw new Error("Gateway environment was not initialized");
	}

	const response = await fetch(`${baseURL.replace(/\/$/, "")}/v1/models`, {
		headers: {
			Authorization: `Bearer ${token}`,
			Accept: "application/json",
		},
	});
	if (!response.ok) {
		throw new Error(
			`Failed to list current gateway models: ${response.status} ${response.statusText}`,
		);
	}

	const payload: unknown = await response.json();
	if (!isRecord(payload) || !Array.isArray(payload.data)) {
		throw new Error("Unexpected /v1/models response: missing data array");
	}

	const chat = new Set<string>();
	const imageOutput = new Set<string>();
	const embedding = new Set<string>();
	const decision = new Set<string>();
	for (const model of payload.data) {
		if (!isRecord(model) || typeof model.id !== "string") continue;
		// System One models also report `["text"]` but are served only on
		// `/typesafe/v1/systemone`, so they cannot generate text.
		if (
			Array.isArray(model.dialects) &&
			model.dialects.includes("systemone")
		) {
			decision.add(model.id);
			continue;
		}
		const outputs = outputModalities(model);
		if (outputs.includes("text")) chat.add(model.id);
		if (outputs.includes("text") && outputs.includes("image")) {
			imageOutput.add(model.id);
		}
		if (outputs.includes("embeddings")) embedding.add(model.id);
	}
	if (chat.size === 0 || embedding.size === 0 || decision.size === 0) {
		throw new Error(
			`The gateway /v1/models endpoint returned ${chat.size} text, ${embedding.size} embedding and ${decision.size} decision models`,
		);
	}
	return {
		chat: [...chat].sort(),
		imageOutput: [...imageOutput].sort(),
		embedding: [...embedding].sort(),
		decision: [...decision].sort(),
	};
}

function isNumberArray(value: unknown): value is number[] {
	return Array.isArray(value) && value.every((v) => typeof v === "number");
}

function expectVector(vector: number[], dimensions: number) {
	expect(vector).toHaveLength(dimensions);
	expect(vector.every((value) => Number.isFinite(value))).toBe(true);
}

async function verifyAllModels(
	modelIds: string[],
	imageOutputIds: ReadonlySet<string>,
	runner: SdkRunner,
): Promise<string[]> {
	const failures: string[] = [];

	for (let index = 0; index < modelIds.length; index += CONCURRENCY) {
		const batch = modelIds.slice(index, index + CONCURRENCY);
		const results = await Promise.all(
			batch.map(async (modelId) => {
				try {
					const { text, hasImage, finishReason } =
						await runner.generate(modelId);
					if (text.trim().length > 0) return null;
					if (imageOutputIds.has(modelId) && hasImage) return null;
					return `${modelId}: generated an empty response (finishReason: ${finishReason})`;
				} catch (error) {
					const message =
						error instanceof Error ? error.message : String(error);
					return `${modelId}: ${message}`;
				}
			}),
		);

		for (const result of results) {
			if (result !== null) failures.push(result);
		}
	}

	return failures;
}

describe("e2e — every currently enabled chat model on AI SDK 6 and 7", () => {
	let modelIds: string[] = [];
	let imageOutputIds = new Set<string>();

	beforeAll(async () => {
		const models = await fetchCurrentModels();
		modelIds = models.chat;
		imageOutputIds = new Set(models.imageOutput);
	});

	for (const runner of SDK_RUNNERS) {
		it(`generates text, or an image for image-output models, with every text-output /v1/models entry using AI SDK ${runner.version}`, async () => {
			const failures = await verifyAllModels(
				modelIds,
				imageOutputIds,
				runner,
			);
			expect(
				failures,
				`AI SDK ${runner.version} failures:\n${failures.join("\n")}`,
			).toEqual([]);
		}, 600_000);
	}

	it("uses the Neon image-generation tool with AI SDK 7", async () => {
		expect(modelIds).toContain(MATRIX_MODELS.openai);
		const gotImage = await withRateLimitRetry(async () => {
			const result = streamTextV7({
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
				maxOutputTokens: 2048,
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

describe("e2e — every currently enabled embedding model on AI SDK 6 and 7", () => {
	let modelIds: string[] = [];

	beforeAll(async () => {
		modelIds = (await fetchCurrentModels()).embedding;
	});

	it("serves every embedding model the provider lists", () => {
		const missing = NEON_EMBEDDING_MODEL_IDS.filter(
			(id) => !modelIds.includes(id),
		);
		expect(missing, `not served: ${missing.join(", ")}`).toEqual([]);
	});

	for (const runner of SDK_RUNNERS) {
		it(`embeds with every embedding /v1/models entry using AI SDK ${runner.version}`, async () => {
			for (const modelId of modelIds) {
				const model = neon.embeddingModel(modelId);
				const single = await runner.embed(
					model,
					"Neon branches are copy-on-write.",
				);
				const many = await runner.embedMany(model, [
					"Neon branches are copy-on-write.",
					"Scale to zero suspends idle computes.",
				]);
				const known: readonly string[] = NEON_EMBEDDING_MODEL_IDS;
				const dimensions = known.includes(modelId)
					? 1024
					: single.length;
				expect(dimensions, modelId).toBeGreaterThan(0);
				expectVector(single, dimensions);
				expect(many, modelId).toHaveLength(2);
				for (const vector of many) expectVector(vector, dimensions);
			}
		}, 120_000);

		it(`splits embedMany over the 150-input gateway limit using AI SDK ${runner.version}`, async () => {
			const served = new Map<string, number[]>();
			const batchSizes: number[] = [];
			const recording = createNeon({
				fetch: async (input, init) => {
					const response = await fetch(input, init);
					const body: unknown =
						typeof init?.body === "string"
							? JSON.parse(init.body)
							: undefined;
					const payload: unknown = await response.clone().json();
					if (
						isRecord(body) &&
						Array.isArray(body.input) &&
						isRecord(payload) &&
						Array.isArray(payload.data)
					) {
						batchSizes.push(body.input.length);
						for (const item of payload.data) {
							if (
								isRecord(item) &&
								typeof item.index === "number" &&
								isNumberArray(item.embedding)
							) {
								served.set(
									String(body.input[item.index]),
									item.embedding,
								);
							}
						}
					}
					return response;
				},
			});
			const values = Array.from(
				{ length: 151 },
				(_, i) => `document ${i}`,
			);
			const embeddings = await runner.embedMany(
				recording.embeddingModel("qwen3-embedding-0-6b"),
				values,
			);
			expect(batchSizes.sort((a, b) => b - a)).toEqual([150, 1]);
			expect(embeddings).toHaveLength(151);
			values.forEach((value, index) => {
				expect(embeddings[index], value).toEqual(served.get(value));
			});
		}, 120_000);
	}

	it("passes dimensions through providerOptions.neon", async () => {
		const [runner] = SDK_RUNNERS;
		const options = { neon: { dimensions: 256 } };
		expectVector(
			await runner.embed(
				neon.embeddingModel("qwen3-embedding-0-6b"),
				"branching",
				options,
			),
			256,
		);
		expectVector(
			await runner.embed(
				neon.embeddingModel("gte-large-en"),
				"branching",
				options,
			),
			1024,
		);
	}, 60_000);

	it("surfaces the gateway's reason for an unknown embedding model", async () => {
		const [runner] = SDK_RUNNERS;
		await expect(
			runner.embed(neon.embeddingModel("nope-embedding"), "branching"),
		).rejects.toThrow(/unknown model/);
	}, 60_000);
});

const DECISION_QUESTIONS = {
	billing: {
		type: "boolean",
		instructions: "Is the user asking about billing?",
		criteria: { true: "Billing related", false: "Not billing" },
	},
	team: {
		type: "choice",
		instructions: "Which team should own this?",
		criteria: { payments: "Payments", frontend: "Frontend" },
	},
	urgency: {
		type: "score",
		instructions: "How urgent is this?",
		criteria: ["Later", "This week", "Now"],
	},
} as const;

describe("e2e — every currently enabled decision model on AI SDK 7", () => {
	let modelIds: string[] = [];

	beforeAll(async () => {
		modelIds = (await fetchCurrentModels()).decision;
	});

	it("decides with every systemone /v1/models entry", async () => {
		const failures: string[] = [];
		for (const modelId of modelIds) {
			try {
				const { answers } = await withRateLimitRetry(() =>
					decide({
						model: neon.decisionModel(modelId),
						state: [
							{
								type: "text",
								text: "I was charged twice this month.",
							},
							{ type: "json", value: { tier: "enterprise" } },
						],
						questions: DECISION_QUESTIONS,
					}),
				);
				expect(answers.billing.type).toBe("boolean");
				expect(answers.team.type).toBe("choice");
				expect(answers.urgency.type).toBe("score");
			} catch (error) {
				failures.push(
					`${modelId}: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}
		expect(failures, `Decision failures:\n${failures.join("\n")}`).toEqual(
			[],
		);
	}, 180_000);

	it("sends one JSON state value as JSON", async () => {
		const { answers } = await withRateLimitRetry(() =>
			decide({
				model: neon.decisionModel(modelIds[0]),
				state: {
					ticket: "Refund me, I was charged twice",
					tier: "enterprise",
				},
				questions: {
					refund: {
						type: "boolean",
						instructions: "Is the customer asking for money back?",
					},
				},
			}),
		);
		expect(answers.refund.type).toBe("boolean");
	}, 180_000);

	it("surfaces the gateway's reason for an unknown decision model", async () => {
		await expect(
			decide({
				model: neon.decisionModel("nope-decision"),
				state: "x",
				questions: { a: { type: "boolean", instructions: "y" } },
			}),
		).rejects.toThrow(/unknown model/);
	}, 60_000);
});
