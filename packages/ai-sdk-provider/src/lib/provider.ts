/**
 * Community Vercel AI SDK provider for the Neon AI Gateway.
 *
 * `createNeon()` returns a provider that routes each model to the best gateway
 * endpoint based on its id (Anthropic → native Messages, OpenAI → native
 * Responses incl. Codex, everything else → unified Chat Completions), so a single
 * `neon('claude-...')` call (same base URL + token) reaches the whole catalog.
 * Ids use the canonical Neon (unprefixed) form; the legacy `databricks-` prefix
 * is also accepted. Configure with the branch-scoped `NEON_AI_GATEWAY_BASE_URL` +
 * `NEON_AI_GATEWAY_TOKEN` emitted by `neonctl env pull` / `neon dev`, or pass
 * `baseURL` / `apiKey` explicitly.
 */
import {
	OpenAICompatibleEmbeddingModel,
	type ProviderErrorStructure,
} from "@ai-sdk/openai-compatible";
import {
	type EmbeddingModelV3,
	type LanguageModelV3,
	NoSuchModelError,
	type ProviderV3,
} from "@ai-sdk/provider";
import {
	createJsonErrorResponseHandler,
	type FetchFunction,
	generateId,
	loadApiKey,
	loadSetting,
	withoutTrailingSlash,
	withUserAgentSuffix,
} from "@ai-sdk/provider-utils";
import { z } from "zod/v4";
import { NeonAnthropicLanguageModel } from "./neon-anthropic-language-model.js";
import { NeonChatLanguageModel } from "./neon-chat-language-model.js";
import type { NeonChatModelId } from "./neon-chat-options.js";
import {
	NeonDecisionModel,
	type NeonDecisionModelId,
} from "./neon-decision-model.js";
import {
	NEON_MAX_EMBEDDINGS_PER_CALL,
	type NeonEmbeddingModelId,
} from "./neon-embedding-options.js";
import { wrapFetchWithGatewayErrorNormalization } from "./neon-gateway-error.js";
import { wrapFetchWithHarmonyNormalization } from "./neon-harmony-normalize.js";
import { getNeonModelRoute } from "./neon-model-capabilities.js";
import { neonOpenAITools } from "./neon-openai-tools.js";
import { NeonResponsesLanguageModel } from "./neon-responses-language-model.js";
import { VERSION } from "./version.js";

const neonErrorSchema = z.object({
	error: z.object({
		message: z.string(),
		type: z.string().nullish(),
		param: z.unknown().nullish(),
		code: z.unknown().nullish(),
	}),
});

export type NeonErrorData = z.infer<typeof neonErrorSchema>;

const neonErrorStructure: ProviderErrorStructure<NeonErrorData> = {
	errorSchema: neonErrorSchema,
	errorToMessage: (data) => data.error.message,
};

/**
 * Recursively remove the JSON Schema `$schema` marker, which some gateway
 * backends (notably Gemini) reject in tool/structured-output schemas. Other
 * backends ignore its absence, so stripping it everywhere is safe.
 */
function stripJsonSchemaMarker(value: unknown): unknown {
	if (Array.isArray(value)) {
		return value.map(stripJsonSchemaMarker);
	}
	if (value !== null && typeof value === "object") {
		const result: Record<string, unknown> = {};
		for (const [key, entry] of Object.entries(value)) {
			if (key === "$schema") {
				continue;
			}
			result[key] = stripJsonSchemaMarker(entry);
		}
		return result;
	}
	return value;
}

function transformNeonRequestBody(
	args: Record<string, unknown>,
): Record<string, unknown> {
	const transformed = { ...args };
	if (transformed.tools != null) {
		transformed.tools = stripJsonSchemaMarker(transformed.tools);
	}
	if (transformed.response_format != null) {
		transformed.response_format = stripJsonSchemaMarker(
			transformed.response_format,
		);
	}
	return transformed;
}

export interface NeonProviderSettings {
	/**
	 * Neon AI Gateway base URL — the branch-scoped host root, e.g.
	 * `https://<branch-id>-api.ai.<region>.aws.neon.tech`. The gateway paths are
	 * appended internally. Falls back to the `NEON_AI_GATEWAY_BASE_URL` env var.
	 */
	baseURL?: string;

	/**
	 * Neon AI Gateway platform token (the `nt_live_...` value). Falls back to the
	 * `NEON_AI_GATEWAY_TOKEN` env var.
	 */
	apiKey?: string;

	/**
	 * Resolve a short-lived bearer token for each request. Takes precedence over
	 * apiKey and NEON_AI_GATEWAY_TOKEN. The callback owns caching and refresh.
	 * Waiting is limited to thirty seconds and respects the request's abort signal.
	 */
	getToken?: () => Promise<string>;

	/** Custom headers to include in the requests. */
	headers?: Record<string, string>;

	/** Custom fetch implementation (e.g. for testing or middleware). */
	fetch?: FetchFunction;
}

export interface NeonProvider extends ProviderV3 {
	/** Creates a Neon AI Gateway model for text generation. */
	(modelId: NeonChatModelId): LanguageModelV3;

	/** Creates a Neon AI Gateway model for text generation. */
	languageModel(modelId: NeonChatModelId): LanguageModelV3;

	/** Creates a Neon AI Gateway chat model for text generation. */
	chat(modelId: NeonChatModelId): LanguageModelV3;

	/** OpenAI Responses tools (e.g. `imageGeneration`) for OpenAI-routed models. */
	tools: typeof neonOpenAITools;

	/**
	 * Creates a Neon AI Gateway embedding model for `embed()` and `embedMany()`.
	 * Provider options go under `providerOptions.neon` (`dimensions`, `user`).
	 */
	embeddingModel(modelId: NeonEmbeddingModelId): EmbeddingModelV3;

	/** @deprecated Use `embeddingModel` instead. */
	textEmbeddingModel(modelId: NeonEmbeddingModelId): EmbeddingModelV3;

	/**
	 * Creates a Neon AI Gateway System One decision model for AI SDK 7's
	 * `experimental_decide` (`ai@7.0.133` and newer).
	 */
	decisionModel(modelId: NeonDecisionModelId): NeonDecisionModel;
}

async function acquireProviderToken(
	getToken: () => Promise<string>,
	signal?: AbortSignal | null,
): Promise<string> {
	signal?.throwIfAborted();
	let timer: ReturnType<typeof setTimeout> | undefined;
	let onAbort: (() => void) | undefined;
	try {
		return await Promise.race([
			Promise.resolve().then(getToken),
			new Promise<never>((_, reject) => {
				onAbort = () => reject(signal?.reason);
				signal?.addEventListener("abort", onAbort, { once: true });
				// Allow both ten-second stages of a Vercel resource-token refresh.
				timer = setTimeout(
					() => reject(new Error("Token acquisition timed out")),
					30_000,
				);
			}),
		]);
	} finally {
		clearTimeout(timer);
		if (onAbort) signal?.removeEventListener("abort", onAbort);
	}
}

export function createNeon(options: NeonProviderSettings = {}): NeonProvider {
	// Resolved lazily so that `createNeon()` and the default `neon` instance do
	// not throw at import time when configuration comes from the environment.
	const getHost = () =>
		withoutTrailingSlash(
			loadSetting({
				settingValue: options.baseURL,
				environmentVariableName: "NEON_AI_GATEWAY_BASE_URL",
				settingName: "baseURL",
				description: "Neon AI Gateway base URL",
			}),
		);

	const getToken = options.getToken;
	const authenticatedFetch: FetchFunction | undefined = getToken
		? async (input, init) => {
				const token = await acquireProviderToken(
					getToken,
					init?.signal ??
						(input instanceof Request ? input.signal : undefined),
				);
				if (!token || token.trim() !== token || /[\r\n]/.test(token)) {
					throw new Error(
						"getToken must return a non-empty bearer token",
					);
				}
				const headers = new Headers(
					init?.headers ??
						(input instanceof Request ? input.headers : undefined),
				);
				headers.set("Authorization", `Bearer ${token}`);
				return (options.fetch ?? globalThis.fetch)(input, {
					...init,
					headers,
				});
			}
		: options.fetch;

	const getHeaders = (extra?: Record<string, string>) =>
		withUserAgentSuffix(
			{
				...(getToken
					? {}
					: {
							Authorization: `Bearer ${loadApiKey({
								apiKey: options.apiKey,
								environmentVariableName:
									"NEON_AI_GATEWAY_TOKEN",
								description: "Neon AI Gateway token",
							})}`,
						}),
				...extra,
				...options.headers,
			},
			`neondatabase/ai-sdk-provider/${VERSION}`,
		);

	// Anthropic models -> native Messages API.
	const createAnthropicModel = (modelId: NeonChatModelId) =>
		new NeonAnthropicLanguageModel(modelId, {
			provider: "neon.anthropic",
			baseURL: `${getHost()}/anthropic/v1`,
			headers: () => getHeaders({ "anthropic-version": "2023-06-01" }),
			fetch: wrapFetchWithGatewayErrorNormalization(
				authenticatedFetch,
				"anthropic",
			),
			generateId,
		});

	// OpenAI models (incl. Codex, only served natively) -> Responses API.
	const createOpenAIModel = (modelId: NeonChatModelId) =>
		new NeonResponsesLanguageModel(modelId, {
			provider: "neon.openai.responses",
			url: ({ path }) => `${getHost()}/openai/v1${path}`,
			headers: getHeaders,
			// This route returns Databricks error envelopes the OpenAI schema
			// cannot read, which reach the caller as a bare "Bad Request".
			// `OpenAIConfig` has no error hook, so the rewrite rides on fetch.
			fetch: wrapFetchWithGatewayErrorNormalization(
				authenticatedFetch,
				"openai",
			),
			fileIdPrefixes: ["file-"],
		});

	// Everything else (Gemini, Llama, Qwen, gpt-oss, ...) -> unified Chat
	// Completions endpoint. Gemini is here because its native endpoint can't stream.
	const createChatModel = (modelId: NeonChatModelId) =>
		new NeonChatLanguageModel(modelId, {
			provider: "neon.chat",
			url: ({ path }) => `${getHost()}/v1${path}`,
			headers: getHeaders,
			// Two wrappers, on disjoint halves of the response: the harmony one
			// rewrites successful bodies whose `content` is an array and returns
			// early on any error, the error one only touches non-2xx bodies. This
			// route emits the same flat `{ error_code, message }` Databricks
			// envelope as the Responses route (an out-of-range `temperature`,
			// say), which `errorStructure` below cannot read on its own.
			//
			// The gateway still returns array `content` for some Gemini models on
			// this route, so the harmony wrapper stays until it no longer does.
			fetch: wrapFetchWithHarmonyNormalization(
				wrapFetchWithGatewayErrorNormalization(
					authenticatedFetch,
					"openai",
				),
			),
			errorStructure: neonErrorStructure,
			transformRequestBody: transformNeonRequestBody,
			supportsStructuredOutputs: true,
		});

	const createEmbeddingModel = (modelId: NeonEmbeddingModelId) =>
		new OpenAICompatibleEmbeddingModel(modelId, {
			provider: "neon.embedding",
			url: ({ path }) => `${getHost()}/v1${path}`,
			headers: getHeaders,
			fetch: wrapFetchWithGatewayErrorNormalization(
				authenticatedFetch,
				"openai",
			),
			errorStructure: neonErrorStructure,
			maxEmbeddingsPerCall: NEON_MAX_EMBEDDINGS_PER_CALL,
		});

	const createDecisionModel = (modelId: NeonDecisionModelId) =>
		new NeonDecisionModel(modelId, {
			provider: "neon.decision",
			url: () => `${getHost()}/typesafe/v1/systemone`,
			headers: getHeaders,
			fetch: wrapFetchWithGatewayErrorNormalization(
				authenticatedFetch,
				"openai",
			),
			failedResponseHandler:
				createJsonErrorResponseHandler(neonErrorStructure),
		});

	const createLanguageModel = (modelId: NeonChatModelId): LanguageModelV3 => {
		switch (getNeonModelRoute(modelId)) {
			case "anthropic":
				return createAnthropicModel(modelId);
			case "openai":
				return createOpenAIModel(modelId);
			default:
				return createChatModel(modelId);
		}
	};

	const provider = (modelId: NeonChatModelId) => createLanguageModel(modelId);

	provider.specificationVersion = "v3" as const;
	provider.languageModel = createLanguageModel;
	provider.chat = createLanguageModel;
	provider.tools = neonOpenAITools;

	provider.embeddingModel = createEmbeddingModel;
	provider.textEmbeddingModel = createEmbeddingModel;
	provider.decisionModel = createDecisionModel;
	provider.imageModel = (modelId: string) => {
		throw new NoSuchModelError({ modelId, modelType: "imageModel" });
	};

	return provider;
}

/** Default Neon provider instance (reads `NEON_AI_GATEWAY_*` env vars). */
export const neon = createNeon();
