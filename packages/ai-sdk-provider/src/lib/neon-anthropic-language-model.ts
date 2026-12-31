import { AnthropicMessagesLanguageModel } from "@ai-sdk/anthropic/internal";
import type {
	LanguageModelV3,
	LanguageModelV3CallOptions,
	LanguageModelV3GenerateResult,
	LanguageModelV3StreamResult,
	SharedV3Warning,
} from "@ai-sdk/provider";
import {
	applyNeonCapabilities,
	mergeStreamStartWarnings,
} from "./neon-capabilities.js";

type AnthropicConfig = ConstructorParameters<
	typeof AnthropicMessagesLanguageModel
>[1];

/**
 * `@ai-sdk/anthropic` 3.0.149 and later send `thinking.block_binding` for Claude
 * 5.6 by default, with no option to turn it off. The gateway answers `Extra
 * inputs are not permitted`.
 */
function omitBlockBinding(
	body: Record<string, unknown>,
): Record<string, unknown> {
	const { thinking, ...others } = body;
	if (
		typeof thinking !== "object" ||
		thinking === null ||
		!("block_binding" in thinking)
	) {
		return body;
	}
	const { block_binding: _, ...rest } = thinking;
	return Object.keys(rest).length > 0
		? { ...others, thinking: rest }
		: others;
}

function blockBindingWarnings(
	providerOptions: LanguageModelV3CallOptions["providerOptions"],
): SharedV3Warning[] {
	return ["anthropic", "neon"].flatMap((key) => {
		const thinking = providerOptions?.[key]?.thinking;
		return typeof thinking === "object" &&
			thinking !== null &&
			"blockBinding" in thinking
			? [
					{
						type: "unsupported" as const,
						feature: `providerOptions.${key}.thinking.blockBinding`,
						details:
							"The gateway rejects it, so the request was sent without it. If a later request fails with `Invalid signature in thinking block`, remove the reasoning parts from earlier assistant messages.",
					},
				]
			: [];
	});
}

/**
 * Language model for Anthropic models served via the Neon AI Gateway's native
 * Messages API (`/anthropic/v1/messages`). Unlocks streaming
 * structured output and native reasoning for Claude.
 *
 * The shared Anthropic model defaults to fine-grained tool-input streaming
 * (`eager_input_streaming: true`) on streaming tool calls, which the gateway
 * rejects (`Extra inputs are not permitted`). We disable it via the model's own
 * `toolStreaming` option so streaming tool calls work. Users can still override.
 *
 * Capability filtering runs here as well as on the unified endpoint. The
 * upstream Anthropic model drops sampling parameters for the Claude versions it
 * knows about, but not for ones released after it, so `claude-opus-5` and
 * `claude-sonnet-5` reached the API and came back
 * `` `temperature` is deprecated for this model ``. Applying our own rules keeps
 * the behaviour tied to what the gateway was measured to accept rather than to
 * the SDK's release date.
 */
export class NeonAnthropicLanguageModel
	extends AnthropicMessagesLanguageModel
	implements LanguageModelV3
{
	constructor(modelId: string, config: AnthropicConfig) {
		// Inherits instead of spreading, so header getters stay live.
		const gatewayConfig: AnthropicConfig = Object.create(config, {
			transformRequestBody: {
				value: (body: Record<string, unknown>, betas: Set<string>) =>
					omitBlockBinding(
						config.transformRequestBody?.(body, betas) ?? body,
					),
			},
		});
		super(modelId, gatewayConfig);
	}

	private withGatewayCompat(options: LanguageModelV3CallOptions): {
		options: LanguageModelV3CallOptions;
		warnings: SharedV3Warning[];
	} {
		const { options: adjusted, warnings } = applyNeonCapabilities(
			this.modelId,
			options,
		);
		warnings.push(...blockBindingWarnings(options.providerOptions));
		const anthropic = adjusted.providerOptions?.anthropic;
		// Respect an explicit user setting.
		if (anthropic != null && "toolStreaming" in anthropic) {
			return { options: adjusted, warnings };
		}
		return {
			options: {
				...adjusted,
				providerOptions: {
					...adjusted.providerOptions,
					anthropic: { ...anthropic, toolStreaming: false },
				},
			},
			warnings,
		};
	}

	override async doGenerate(
		options: LanguageModelV3CallOptions,
	): Promise<LanguageModelV3GenerateResult> {
		const { options: adjusted, warnings } = this.withGatewayCompat(options);
		const result = await super.doGenerate(adjusted);
		return warnings.length > 0
			? { ...result, warnings: [...warnings, ...result.warnings] }
			: result;
	}

	override async doStream(
		options: LanguageModelV3CallOptions,
	): Promise<LanguageModelV3StreamResult> {
		const { options: adjusted, warnings } = this.withGatewayCompat(options);
		const result = await super.doStream(adjusted);
		return warnings.length > 0
			? {
					...result,
					stream: result.stream.pipeThrough(
						mergeStreamStartWarnings(warnings),
					),
				}
			: result;
	}
}
