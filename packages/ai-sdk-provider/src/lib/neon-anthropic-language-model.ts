import { AnthropicMessagesLanguageModel } from "@ai-sdk/anthropic/internal";
import type {
	LanguageModelV3,
	LanguageModelV3CallOptions,
	LanguageModelV3GenerateResult,
	LanguageModelV3StreamResult,
	SharedV3ProviderOptions,
	SharedV3Warning,
} from "@ai-sdk/provider";
import {
	applyNeonCapabilities,
	mergeStreamStartWarnings,
} from "./neon-capabilities.js";

const BLOCK_BINDING_DETAILS =
	"The request was sent without it. The gateway rejects it. If a request fails because a thinking block is bound to a different conversation, remove the reasoning parts from earlier messages.";

/**
 * `@ai-sdk/anthropic` 3.0.149 and later send `thinking.block_binding` for Claude
 * 5.6 by default, with no option to turn it off. The gateway answers `Extra
 * inputs are not permitted`.
 */
function omitBlockBinding(
	body: Record<string, unknown>,
): Record<string, unknown> {
	const { thinking } = body;
	if (
		typeof thinking !== "object" ||
		thinking === null ||
		!("block_binding" in thinking)
	) {
		return body;
	}
	const { block_binding: _, ...rest } = thinking;
	return { ...body, thinking: rest };
}

/** Drops an explicit `thinking.blockBinding` and warns about it. */
function withoutBlockBinding(
	anthropic: SharedV3ProviderOptions[string] | undefined,
	warnings: SharedV3Warning[],
): SharedV3ProviderOptions[string] | undefined {
	const thinking = anthropic?.thinking;
	if (
		typeof thinking !== "object" ||
		thinking === null ||
		Array.isArray(thinking) ||
		!("blockBinding" in thinking)
	) {
		return anthropic;
	}
	warnings.push({
		type: "unsupported",
		feature: "thinking.blockBinding",
		details: BLOCK_BINDING_DETAILS,
	});
	const { thinking: _, ...options } = anthropic ?? {};
	const { blockBinding: __, ...rest } = thinking;
	return Object.keys(rest).length > 0
		? { ...options, thinking: rest }
		: options;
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
	constructor(
		...[modelId, config]: ConstructorParameters<
			typeof AnthropicMessagesLanguageModel
		>
	) {
		super(modelId, {
			...config,
			transformRequestBody: (body, betas) =>
				omitBlockBinding(
					config.transformRequestBody?.(body, betas) ?? body,
				),
		});
	}

	private withGatewayCompat(options: LanguageModelV3CallOptions): {
		options: LanguageModelV3CallOptions;
		warnings: SharedV3Warning[];
	} {
		const { options: adjusted, warnings } = applyNeonCapabilities(
			this.modelId,
			options,
		);
		const anthropic = withoutBlockBinding(
			adjusted.providerOptions?.anthropic,
			warnings,
		);
		// Respect an explicit user setting.
		const toolStreaming =
			anthropic != null && "toolStreaming" in anthropic
				? anthropic.toolStreaming
				: false;
		return {
			options: {
				...adjusted,
				providerOptions: {
					...adjusted.providerOptions,
					anthropic: { ...anthropic, toolStreaming },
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
