import type {
	LanguageModelV3CallOptions,
	LanguageModelV3Message,
	LanguageModelV3Prompt,
	LanguageModelV3StreamPart,
	SharedV3ProviderOptions,
	SharedV3Warning,
} from "@ai-sdk/provider";
import { getNeonModelCapabilities } from "./neon-model-capabilities.js";

const PENALTY_DETAILS =
	"The request was sent without it. Check getNeonModelCapabilities('<model-id>').supportsPenalties before setting penalties.";
const GENERIC_DETAILS =
	"The request was sent without it. Call getNeonModelCapabilities('<model-id>') to see which sampling parameters this model takes, or steer it through the prompt.";
const CLAUDE_REASONING_EFFORT_DETAILS =
	"The request was sent without it. Claude takes providerOptions.anthropic.effort instead.";
const GEMINI_REASONING_EFFORT_DETAILS =
	"The request was sent without it. Check getNeonModelCapabilities('<model-id>').supportsReasoningEffort before setting it.";

/**
 * Drop call options the resolved model's upstream backend does not accept and
 * collect a warning for each, so callers get a clear signal instead of a hard
 * `400` from the gateway. For Gemini and Gemma, several system messages are
 * also joined into one, without a warning, since no instruction is dropped.
 */
export function applyNeonCapabilities(
	modelId: string,
	options: LanguageModelV3CallOptions,
): { options: LanguageModelV3CallOptions; warnings: SharedV3Warning[] } {
	const caps = getNeonModelCapabilities(modelId);
	const warnings: SharedV3Warning[] = [];
	const patch: Partial<LanguageModelV3CallOptions> = {};

	// The AI SDK prints the provider, the model id and the feature name ahead of
	// `details`, so each reason says only what those cannot: that the call still
	// went out, and what to reach for instead. Restating the feature name or
	// asserting a 400 for the unrecognised case is the overstatement this
	// wording exists to avoid.
	const drop = (
		feature: string,
		details: string,
		type: "unsupported" | "compatibility" = "unsupported",
	) => {
		warnings.push({ type, feature, details });
	};

	// Precautionary rather than measured, so it is flagged as a compatibility
	// choice: the SDK renders `unsupported` as a flat "is not supported", which
	// would contradict the hedge in the sentence that follows it.
	const unrecognizedClaude = caps.claudeSamplingUnrecognized === true;
	const samplingDetails = unrecognizedClaude
		? "This Claude version was not recognised. Claude 4.7 and newer reject sampling parameters, so the request was sent without it as a precaution; set `providerOptions.anthropic.effort` instead."
		: caps.family === "anthropic"
			? "The request was sent without it. Claude 4.7 and newer reject sampling parameters; use `providerOptions.anthropic.effort` (low | medium | high | xhigh | max) to steer these models."
			: GENERIC_DETAILS;
	const samplingType = unrecognizedClaude ? "compatibility" : "unsupported";

	if (options.temperature != null && !caps.supportsTemperature) {
		patch.temperature = undefined;
		drop("temperature", samplingDetails, samplingType);
	}
	if (options.topP != null && !caps.supportsTopP) {
		patch.topP = undefined;
		drop("topP", samplingDetails, samplingType);
	}

	// Anthropic-style models accept only one of temperature / topP.
	const effectiveTemperature =
		"temperature" in patch ? patch.temperature : options.temperature;
	const effectiveTopP = "topP" in patch ? patch.topP : options.topP;
	if (
		caps.temperatureTopPMutuallyExclusive &&
		effectiveTemperature != null &&
		effectiveTopP != null
	) {
		patch.topP = undefined;
		warnings.push({
			type: "compatibility",
			feature: "topP",
			details:
				"Anthropic models accept only one of temperature or topP; topP was dropped and temperature kept.",
		});
	}

	if (options.frequencyPenalty != null && !caps.supportsPenalties) {
		patch.frequencyPenalty = undefined;
		drop("frequencyPenalty", PENALTY_DETAILS);
	}
	if (options.presencePenalty != null && !caps.supportsPenalties) {
		patch.presencePenalty = undefined;
		drop("presencePenalty", PENALTY_DETAILS);
	}
	if (options.seed != null && !caps.supportsSeed) {
		patch.seed = undefined;
		drop("seed", GENERIC_DETAILS);
	}

	if (options.stopSequences != null && !caps.supportsStopSequences) {
		patch.stopSequences = undefined;
		drop("stopSequences", GENERIC_DETAILS);
	}

	if (!caps.supportsReasoningEffort) {
		const { providerOptions } = options;
		const hasProviderEffort =
			providerOptions != null &&
			Object.values(providerOptions).some(
				(group) =>
					"reasoningEffort" in group && group.reasoningEffort != null,
			);

		if (hasProviderEffort) {
			drop(
				"reasoningEffort",
				caps.family === "google"
					? GEMINI_REASONING_EFFORT_DETAILS
					: CLAUDE_REASONING_EFFORT_DETAILS,
			);
			if (providerOptions != null) {
				const cleaned: SharedV3ProviderOptions = {};
				for (const [key, group] of Object.entries(providerOptions)) {
					if ("reasoningEffort" in group) {
						const { reasoningEffort: _removed, ...rest } = group;
						cleaned[key] = rest;
					} else {
						cleaned[key] = group;
					}
				}
				patch.providerOptions = cleaned;
			}
		}
	}

	const gemma = modelId.toLowerCase().includes("gemma");
	if (caps.family === "google" || gemma) {
		const prompt = joinSystemMessages(options.prompt, gemma);
		if (prompt !== options.prompt) {
			patch.prompt = prompt;
		}
	}

	if (Object.keys(patch).length === 0) {
		return { options, warnings };
	}
	return { options: { ...options, ...patch }, warnings };
}

type SystemMessage = Extract<LanguageModelV3Message, { role: "system" }>;

/**
 * Gemini answers a second system message with `400 Gemini models only support
 * one system prompt.`, adjacent or not, while one system message is accepted
 * at any position. Join them into one where the first was, so the AI SDK's
 * `system` option and system entries in `messages` can be combined.
 *
 * Gemma's chat template takes a system prompt only at index 0 and counts a
 * system message anywhere else as a turn, so `[user, assistant, system, user]`
 * fails with `Conversation roles must alternate user/assistant/...`. With
 * `leading`, the joined message is moved to the front, even when it is the
 * only one.
 */
function joinSystemMessages(
	prompt: LanguageModelV3Prompt,
	leading: boolean,
): LanguageModelV3Prompt {
	const systems = prompt.filter(
		(message): message is SystemMessage => message.role === "system",
	);
	if (
		systems.length === 0 ||
		(systems.length === 1 && (!leading || prompt[0] === systems[0]))
	) {
		return prompt;
	}

	let providerOptions: SharedV3ProviderOptions | undefined;
	for (const message of systems) {
		for (const [key, group] of Object.entries(
			message.providerOptions ?? {},
		)) {
			providerOptions ??= {};
			providerOptions[key] = { ...providerOptions[key], ...group };
		}
	}
	const joined: SystemMessage = {
		role: "system",
		content: systems.map((message) => message.content).join("\n\n"),
		...(providerOptions ? { providerOptions } : {}),
	};

	if (leading) {
		return [
			joined,
			...prompt.filter((message) => message.role !== "system"),
		];
	}
	return prompt
		.filter(
			(message) => message.role !== "system" || message === systems[0],
		)
		.map((message) => (message === systems[0] ? joined : message));
}

/**
 * Merge additional warnings into the `stream-start` part of a model stream.
 */
export function mergeStreamStartWarnings(extra: SharedV3Warning[]) {
	let merged = false;
	return new TransformStream<
		LanguageModelV3StreamPart,
		LanguageModelV3StreamPart
	>({
		transform(part, controller) {
			if (!merged && part.type === "stream-start") {
				merged = true;
				controller.enqueue({
					...part,
					warnings: [...extra, ...part.warnings],
				});
			} else {
				controller.enqueue(part);
			}
		},
	});
}
