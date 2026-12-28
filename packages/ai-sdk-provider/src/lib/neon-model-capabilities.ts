export type NeonModelFamily =
	| "anthropic"
	| "google"
	| "openai"
	| "meta"
	| "other";

/**
 * Which gateway endpoint a model should be routed to.
 *
 * - `anthropic`: native Messages API — streaming structured output + native reasoning.
 * - `openai`: native Responses API — models served only natively (e.g. Codex),
 *   native reasoning, and the image-generation tool.
 * - `mlflow`: the unified, OpenAI-compatible endpoint (the fallback). Gemini is
 *   routed here because the gateway's native Gemini endpoint does not support
 *   streaming (`streamGenerateContent` is rejected).
 */
export type NeonModelRoute = "anthropic" | "openai" | "mlflow";

export function getNeonModelRoute(modelId: string): NeonModelRoute {
	const id = modelId.toLowerCase();
	if (id.includes("claude")) {
		return "anthropic";
	}
	// OpenAI proprietary models (gpt-4/gpt-5 families, Codex) are served only via
	// the native Responses API. `gpt-oss` is open-weight and served on the
	// unified chat endpoint, so it is intentionally excluded here.
	if (
		(id.includes("gpt-") && !id.includes("gpt-oss")) ||
		id.includes("codex")
	) {
		return "openai";
	}
	return "mlflow";
}

export interface NeonModelCapabilities {
	family: NeonModelFamily;
	supportsTemperature: boolean;
	supportsTopP: boolean;
	/**
	 * Whether `temperature` and `topP` may be sent together. Anthropic models
	 * accept only one of the two.
	 */
	temperatureTopPMutuallyExclusive: boolean;
	supportsPenalties: boolean;
	supportsSeed: boolean;
	supportsStopSequences: boolean;
	supportsReasoningEffort: boolean;
	/**
	 * True when a `claude-*` id could not be parsed into a version and was
	 * assumed to be new. The sampling restriction is then a precaution rather
	 * than something measured, and the warning says so instead of asserting a
	 * capability nobody checked.
	 */
	claudeSamplingUnrecognized?: boolean;
}

/**
 * Gemini models the gateway rejects penalties on, by measurement. Their older
 * siblings accept them, so this cannot be derived from the id.
 *
 * Matched exactly rather than by substring: `gemini-3-6-flash` is a prefix of
 * any `gemini-3-6-flash-*` id Google may ship next, and inheriting a measured
 * restriction on the strength of a shared prefix is how the Gemini rule was
 * wrong for these two in the first place.
 */
const GEMINI_NO_PENALTIES = new Set([
	"gemini-3-1-flash-image",
	"gemini-3-5-flash-lite",
	"gemini-3-6-flash",
	"gemini-3-7-flash",
	"gemini-3-8-flash",
	"gemini-3-pro-image",
	"gemini-4-argon",
	"gemini-4-carbon",
	"gemini-4-hydrogen",
	"gemini-4-neon",
	"gemini-helium",
	"gemini-nano-banana-2-1",
	"gemini-nano-banana-3",
]);

/** Gemini models that reject `temperature` and `topP` outright. */
const GEMINI_NO_SAMPLING = new Set([
	"gemini-3-6-flash",
	"gemini-3-7-flash",
	"gemini-3-8-flash",
	"gemini-4-argon",
	"gemini-4-carbon",
	"gemini-4-hydrogen",
	"gemini-4-neon",
	"gemini-helium",
	"gemini-nano-banana-2-1",
	"gemini-nano-banana-3",
]);

/** Gemini models that answer `seed` with `seed is not supported for this model`. */
const GEMINI_NO_SEED = new Set(["gemini-nano-banana-3"]);

/**
 * Gemini models that answer `reasoning_effort` with
 * `Unknown name "reasoning_effort" at 'generation_config'`.
 */
const GEMINI_NO_REASONING_EFFORT = new Set([
	"gemini-4-hydrogen",
	"gemini-helium",
	"gemini-nano-banana-2-1",
	"gemini-nano-banana-3",
]);

/**
 * GPT-5 ids that reject `temperature` despite carrying a minor version.
 *
 * The version rule below reads `gpt-5-5-pro` as 5.5 and concludes it takes
 * sampling parameters. It does not — the Responses API answers
 * `Unsupported parameter: temperature`. Measured the same for `top_p`, and for
 * gpt-5.5 and the gpt-5.6 family at their default reasoning effort.
 *
 * The Responses API accepts `temperature` and `top_p` only when reasoning effort
 * is `none`, so these values describe each model's default effort. gpt-5.1
 * through gpt-5.4 default to `none` and accept both; with effort `low` they
 * reject them too. gpt-5.5 and gpt-5.6 accept both when effort is `none`.
 */
const GPT5_NO_SAMPLING = new Set([
	"gpt-5-5",
	"gpt-5-5-pro",
	"gpt-5-6-luna",
	"gpt-5-6-sol",
	"gpt-5-6-terra",
]);

/**
 * GPT-6 ids that reject `temperature` and `top_p` on the Responses API at their
 * default reasoning effort
 * (`Unsupported parameter: 'temperature' is not supported with this model`).
 * gpt-6-sol, gpt-6-luna and gpt-6-1-terra accept both when effort is `none`;
 * gpt-6-astra, gpt-6-1-sol, gpt-6-2-astra, gpt-6-2-sol and gpt-6-3-astra reject
 * effort `none`, so they never accept them.
 * Exact ids: a future gpt-6-* is unmeasured.
 */
const GPT6_NO_SAMPLING = new Set([
	"gpt-6-1-sol",
	"gpt-6-1-terra",
	"gpt-6-2-astra",
	"gpt-6-2-sol",
	"gpt-6-3-astra",
	"gpt-6-astra",
	"gpt-6-luna",
	"gpt-6-sol",
]);

/**
 * The gateway accepts an optional `databricks-` prefix on any id, so strip it
 * before an exact-match lookup. Prefix rules elsewhere in this file tolerate it
 * incidentally; exact matches do not.
 */
function canonicalId(id: string): string {
	return id.startsWith("databricks-") ? id.slice("databricks-".length) : id;
}

const PERMISSIVE: Omit<NeonModelCapabilities, "family"> = {
	supportsTemperature: true,
	supportsTopP: true,
	temperatureTopPMutuallyExclusive: false,
	supportsPenalties: true,
	supportsSeed: true,
	supportsStopSequences: true,
	supportsReasoningEffort: true,
};

/**
 * Whether a Claude id predates the 4.7 cutoff where the gateway stopped
 * accepting `temperature` and `top_p`. Ids look like `claude-<tier>-<major>` or
 * `claude-<tier>-<major>-<minor>`, optionally behind the legacy `databricks-`
 * prefix. An id we cannot parse is treated as new, which is the safe direction.
 */
function claudeVersion(id: string): { major: number; minor: number } | null {
	// Anchored: `claude-opus-4-beta` and `claude-opus-4.7` must not match their
	// leading digits and be read as old models. A dated id such as
	// `claude-3-5-sonnet-20241022` does not parse either, and is reported as
	// unrecognised rather than silently classified.
	const match = /^(?:databricks-)?claude-[a-z]+-(\d+)(?:-(\d+))?$/.exec(id);
	if (!match) {
		return null;
	}
	return {
		major: Number(match[1]),
		minor: match[2] === undefined ? 0 : Number(match[2]),
	};
}

/**
 * Heuristic, prefix-based capability detection for MLflow-routed Neon models.
 *
 * The unified endpoint proxies to heterogeneous upstream providers, each of
 * which accepts a different subset of the OpenAI-style parameters the AI SDK
 * emits. Sending a parameter an upstream rejects results in a hard `400`, so we
 * strip the parameters a family is known to reject and surface a warning
 * instead. Unknown/untested models stay permissive (passed through unchanged).
 */
export function getNeonModelCapabilities(
	modelId: string,
): NeonModelCapabilities {
	const id = modelId.toLowerCase();

	// Anthropic (Claude): rejects penalties and seed, accepts only one of
	// temperature/topP, and rejects the OpenAI `reasoning_effort` field.
	//
	// From Claude 4.7 onward the gateway also rejects non-default sampling
	// entirely — `does not support the temperature parameter` /
	// `does not support sampling parameters: top_p` — because those models are
	// steered with `output_config.effort` instead. Measured: 4.1/4.5/4.6 accept
	// both, 4.7/4.8/5 reject both, and every id accepts the default
	// `temperature: 1.0`. A version comparison rather than a list of ids, so a
	// future Claude inherits the restriction: dropping a parameter the model
	// would have accepted costs a warning, claiming one it rejects costs a 400.
	if (id.includes("claude")) {
		const version = claudeVersion(id);
		const sampling =
			version !== null &&
			(version.major < 4 || (version.major === 4 && version.minor <= 6));
		return {
			family: "anthropic",
			supportsTemperature: sampling,
			supportsTopP: sampling,
			temperatureTopPMutuallyExclusive: true,
			supportsPenalties: false,
			supportsSeed: false,
			supportsStopSequences: true,
			supportsReasoningEffort: false,
			...(version === null ? { claudeSamplingUnrecognized: true } : {}),
		};
	}

	// Google (Gemini): accepts standard sampling params, and Gemini 3 takes
	// `reasoning_effort` — the gateway maps it onto Gemini's thinking config.
	// Measured on gemini-3-6-flash: `low` produces 0-111 reasoning tokens and
	// `high` 325-376. `minimal` is answered with a 400 (`Thinking level is
	// unsupported: THINKING_LEVEL_MINIMAL`).
	//
	// Newer Gemini models are stricter, and not in a way the id predicts: the
	// gateway rejects penalties on `gemini-3-5-flash-lite` while accepting them
	// on `gemini-3-1-flash-lite`, so neither the version nor the `-lite` suffix
	// is the rule. The `GEMINI_NO_SAMPLING` ids refuse temperature and topP
	// outright ("does not support the temperature parameter"). The sets above
	// are listed by id because that is what was measured; a new Gemini model
	// inherits the permissive default until someone measures it.
	if (id.includes("gemini")) {
		const canonical = canonicalId(id);
		const acceptsSampling = !GEMINI_NO_SAMPLING.has(canonical);
		return {
			family: "google",
			...PERMISSIVE,
			supportsTemperature: acceptsSampling,
			supportsTopP: acceptsSampling,
			supportsPenalties: !GEMINI_NO_PENALTIES.has(canonical),
			supportsSeed: !GEMINI_NO_SEED.has(canonical),
			supportsReasoningEffort: !GEMINI_NO_REASONING_EFFORT.has(canonical),
		};
	}

	// OpenAI GPT-5 reasoning family (routed to the native Responses API). The
	// Responses model strips parameters the Responses API doesn't accept
	// (penalties, seed, stop), but its reasoning-model detection matches the bare
	// model id (`gpt-5`), which the gateway's optional `databricks-` prefix can
	// defeat. So we only handle the temperature/topP restriction here: the
	// original gpt-5 / gpt-5-mini / gpt-5-nano require the default temperature and
	// reject topP, while gpt-5.1+ (a minor version digit follows) accept them
	// again. The regex matches both prefixed and unprefixed ids.
	if (/gpt-5/.test(id)) {
		const hasMinorVersion =
			/gpt-5[.-]\d/.test(id) && !GPT5_NO_SAMPLING.has(canonicalId(id));
		return {
			family: "openai",
			supportsTemperature: hasMinorVersion,
			supportsTopP: hasMinorVersion,
			temperatureTopPMutuallyExclusive: false,
			supportsPenalties: true,
			supportsSeed: true,
			supportsStopSequences: true,
			supportsReasoningEffort: true,
		};
	}

	// The gpt-5 minor-version rule does not match gpt-6.
	if (GPT6_NO_SAMPLING.has(canonicalId(id))) {
		return {
			family: "openai",
			supportsTemperature: false,
			supportsTopP: false,
			temperatureTopPMutuallyExclusive: false,
			supportsPenalties: true,
			supportsSeed: true,
			supportsStopSequences: true,
			supportsReasoningEffort: true,
		};
	}

	// Meta (Llama): rejects penalties and seed; accepts sampling params and stop.
	if (id.includes("llama")) {
		return {
			family: "meta",
			supportsTemperature: true,
			supportsTopP: true,
			temperatureTopPMutuallyExclusive: false,
			supportsPenalties: false,
			supportsSeed: false,
			supportsStopSequences: true,
			supportsReasoningEffort: true,
		};
	}

	// Everything else on the unified endpoint rejects penalties with
	// `parameter "frequency_penalty" must be equal to 0`. Only the older Gemini
	// models, handled above, accept them. Seed and stop vary, so each family
	// carries what was measured rather than inheriting a guess.
	if (id.includes("gpt-oss")) {
		return {
			family: "other",
			...PERMISSIVE,
			supportsPenalties: false,
			supportsSeed: false,
			supportsStopSequences: false,
		};
	}

	if (id.includes("qwen") || id.includes("gemma")) {
		return {
			family: "other",
			...PERMISSIVE,
			supportsPenalties: false,
			supportsSeed: false,
		};
	}

	if (
		id.includes("glm") ||
		id.includes("kimi") ||
		id.includes("grok") ||
		id.includes("deepseek")
	) {
		return { family: "other", ...PERMISSIVE, supportsPenalties: false };
	}

	// Accepts `temperature` only as 1 and `top_p` only as 0.99, and answers any
	// other value with `This model accepts 'temperature' only with the value 1`.
	// Exact id: other Amazon models are unmeasured.
	if (canonicalId(id) === "amazon-ergo-1-0") {
		return {
			family: "other",
			...PERMISSIVE,
			supportsTemperature: false,
			supportsTopP: false,
			supportsPenalties: false,
		};
	}

	return { family: "other", ...PERMISSIVE };
}
