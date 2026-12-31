import type {
	LanguageModelV3CallOptions,
	LanguageModelV3Prompt,
} from "@ai-sdk/provider";
import { describe, expect, it } from "vitest";
import { applyNeonCapabilities } from "./neon-capabilities.js";

/**
 * The sentence a user reads in their terminal is the artifact here, so it is
 * asserted rather than left to drift. Two rounds of review went into this
 * wording: it must not name the family (which is the literal string "other" for
 * half the unified catalog), must not restate what the AI SDK already prints
 * ahead of it, and must not assert a 400 for a model nobody measured.
 */
const call = (
	overrides: Partial<LanguageModelV3CallOptions>,
): LanguageModelV3CallOptions =>
	({
		prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
		...overrides,
	}) as LanguageModelV3CallOptions;

const detailsFor = (
	modelId: string,
	overrides: Partial<LanguageModelV3CallOptions>,
) =>
	applyNeonCapabilities(modelId, call(overrides)).warnings.map((w) => ({
		type: w.type,
		feature: "feature" in w ? w.feature : undefined,
		details: "details" in w ? w.details : undefined,
	}));

describe("applyNeonCapabilities warnings", () => {
	it("names the Anthropic effort option, not the OpenAI spelling it drops", () => {
		const [warning] = detailsFor("claude-opus-5", { temperature: 0.2 });

		expect(warning.details).toContain("providerOptions.anthropic.effort");
		// `reasoningEffort` is dropped on every Claude id, so pointing there would
		// send the reader at the one adjacent name that does not work.
		expect(warning.details).not.toMatch(/\breasoningEffort\b/);
	});

	it("never interpolates the capability family into the sentence", () => {
		for (const id of ["gpt-oss-120b", "glm-5-2", "qwen35-122b-a10b"]) {
			const [warning] = detailsFor(id, { frequencyPenalty: 0.5 });
			expect({ id, details: warning.details }).toEqual({
				id,
				details: expect.not.stringContaining("other"),
			});
		}
	});

	it("does not tell a Gemini caller that only Gemini accepts penalties", () => {
		// gemini-3-6-flash and gemini-3-5-flash-lite reject penalties while their
		// older siblings accept them, so a rule phrased around the family reads as
		// a contradiction to exactly the users who now hit it.
		for (const id of ["gemini-3-6-flash", "gemini-3-5-flash-lite"]) {
			const [warning] = detailsFor(id, { frequencyPenalty: 0.5 });
			expect({ id, details: warning.details }).toEqual({
				id,
				details: expect.not.stringContaining("Only Gemini"),
			});
			// The sentence has to add something the SDK's own prefix did not; it
			// already prints provider, model, feature and "is not supported".
			expect(warning.details).toContain("getNeonModelCapabilities");
		}
	});

	// Claude routes through /anthropic/v1, not the unified chat endpoint, so a
	// penalty warning phrased around "the unified endpoint" would be false for
	// every Claude model that receives it.
	it("keeps the penalty warning true on routes other than unified chat", () => {
		for (const id of ["claude-opus-5", "kimi-k3", "gemini-3-6-flash"]) {
			const warning = detailsFor(id, { frequencyPenalty: 0.5 }).find(
				(w) => w.feature === "frequencyPenalty",
			);
			expect({ id, details: warning?.details }).toEqual({
				id,
				details: expect.not.stringContaining("unified endpoint"),
			});
		}
	});

	// temperature and topP read `samplingDetails`, not GENERIC_DETAILS, so the
	// penalty assertions above did not cover them and the old wording survived
	// one round of review on exactly the parameter the finding was about.
	it("gives temperature and topP the same actionable wording as everything else", () => {
		const warnings = detailsFor("gemini-3-6-flash", {
			temperature: 0.2,
			topP: 0.9,
		});

		expect(warnings.map((w) => w.feature)).toEqual(["temperature", "topP"]);
		for (const warning of warnings) {
			expect(warning.details).toContain(
				"The request was sent without it",
			);
			expect(warning.details).toContain("getNeonModelCapabilities");
		}
	});

	it("drops the sampling and penalty options gemini-4-carbon rejects, and keeps seed and stop", () => {
		const { options, warnings } = applyNeonCapabilities(
			"gemini-4-carbon",
			call({
				temperature: 0.2,
				topP: 0.9,
				frequencyPenalty: 0.5,
				presencePenalty: 0.5,
				seed: 42,
				stopSequences: ["zzz"],
			}),
		);

		expect(warnings.map((w) => ("feature" in w ? w.feature : ""))).toEqual([
			"temperature",
			"topP",
			"frequencyPenalty",
			"presencePenalty",
		]);
		expect({
			temperature: options.temperature,
			topP: options.topP,
			frequencyPenalty: options.frequencyPenalty,
			presencePenalty: options.presencePenalty,
			seed: options.seed,
			stopSequences: options.stopSequences,
		}).toEqual({
			temperature: undefined,
			topP: undefined,
			frequencyPenalty: undefined,
			presencePenalty: undefined,
			seed: 42,
			stopSequences: ["zzz"],
		});
	});

	it("drops reasoningEffort for Gemini without pointing at Claude's option", () => {
		const { options, warnings } = applyNeonCapabilities(
			"gemini-nano-banana-3",
			{
				prompt: [],
				providerOptions: {
					neon: { reasoningEffort: "high", other: "kept" },
				},
			},
		);

		expect(options.providerOptions).toEqual({ neon: { other: "kept" } });
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toMatchObject({
			type: "unsupported",
			feature: "reasoningEffort",
		});
		expect(JSON.stringify(warnings)).not.toMatch(/claude|anthropic/i);
	});

	it("points a Claude caller at the effort option when reasoningEffort is dropped", () => {
		const [warning] = detailsFor("claude-opus-5", {
			providerOptions: { neon: { reasoningEffort: "high" } },
		});

		expect(warning.feature).toBe("reasoningEffort");
		expect(warning.details).toContain("The request was sent without it");
		expect(warning.details).toContain("providerOptions.anthropic.effort");
	});

	it("hedges rather than asserting a 400 for an unrecognised Claude id", () => {
		const [warning] = detailsFor("claude-3-5-sonnet-20241022", {
			temperature: 0.2,
		});

		expect(warning.details).toContain("not recognised");
		expect(warning.details).toContain("as a precaution");
		// `unsupported` renders as a flat "is not supported", contradicting the hedge.
		expect(warning.type).toBe("compatibility");
	});

	it("states the measured rule for a Claude id it does recognise", () => {
		const [warning] = detailsFor("claude-opus-5", { temperature: 0.2 });

		expect(warning.type).toBe("unsupported");
		expect(warning.details).toContain("Claude 4.7 and newer");
		expect(warning.details).toContain("The request was sent without it");
	});

	it("keeps temperature and drops topP when a Claude call sets both", () => {
		const { options } = applyNeonCapabilities(
			"claude-opus-4-6",
			call({ temperature: 0.2, topP: 0.9 }),
		);

		expect(options.temperature).toBe(0.2);
		expect(options.topP).toBeUndefined();
		expect(
			detailsFor("claude-opus-4-6", { temperature: 0.2, topP: 0.9 })[0],
		).toEqual({
			type: "compatibility",
			feature: "topP",
			details: expect.stringContaining(
				"topP was dropped and temperature kept",
			),
		});
	});
});

describe("applyNeonCapabilities system messages", () => {
	const system = (
		content: string,
		providerOptions?: LanguageModelV3CallOptions["providerOptions"],
	): LanguageModelV3Prompt[number] => ({
		role: "system",
		content,
		...(providerOptions ? { providerOptions } : {}),
	});
	const user = (text: string): LanguageModelV3Prompt[number] => ({
		role: "user",
		content: [{ type: "text", text }],
	});
	const assistant = (text: string): LanguageModelV3Prompt[number] => ({
		role: "assistant",
		content: [{ type: "text", text }],
	});

	it("joins consecutive system messages into one for Gemini", () => {
		const { options, warnings } = applyNeonCapabilities(
			"gemini-3-flash",
			call({
				prompt: [
					system("Be terse."),
					system("Answer in French."),
					user("hi"),
				],
			}),
		);

		expect(options.prompt).toEqual([
			system("Be terse.\n\nAnswer in French."),
			user("hi"),
		]);
		expect(warnings).toEqual([]);
	});

	it("moves a later system message into the first one and keeps the turn order", () => {
		const { options } = applyNeonCapabilities(
			"gemini-3-flash",
			call({
				prompt: [
					user("q1"),
					system("Be terse."),
					assistant("a1"),
					system("Answer in French."),
					user("q2"),
				],
			}),
		);

		expect(options.prompt).toEqual([
			user("q1"),
			system("Be terse.\n\nAnswer in French."),
			assistant("a1"),
			user("q2"),
		]);
	});

	it("keeps the provider options of every merged system message", () => {
		const { options } = applyNeonCapabilities(
			"gemini-3-flash",
			call({
				prompt: [
					system("a", { openaiCompatible: { name: "first" } }),
					system("b", {
						openaiCompatible: { extra: 1 },
						other: { x: true },
					}),
					user("hi"),
				],
			}),
		);

		expect(options.prompt[0]).toEqual(
			system("a\n\nb", {
				openaiCompatible: { name: "first", extra: 1 },
				other: { x: true },
			}),
		);
	});

	it("applies to Gemini ids behind the databricks- prefix", () => {
		const { options } = applyNeonCapabilities(
			"databricks-gemini-3-1-pro",
			call({ prompt: [system("a"), system("b"), user("hi")] }),
		);

		expect(options.prompt).toEqual([system("a\n\nb"), user("hi")]);
	});

	it("leaves a single Gemini system message where it is", () => {
		for (const prompt of [
			[system("a"), user("hi")],
			[user("q1"), assistant("a1"), system("a"), user("q2")],
		]) {
			const options = call({ prompt });
			expect(
				applyNeonCapabilities("gemini-3-flash", options).options,
			).toBe(options);
		}
	});

	it("moves a single later Gemma system message to the front", () => {
		const { options, warnings } = applyNeonCapabilities(
			"gemma-3-12b",
			call({
				prompt: [user("q1"), assistant("a1"), system("a"), user("q2")],
			}),
		);

		expect(options.prompt).toEqual([
			system("a"),
			user("q1"),
			assistant("a1"),
			user("q2"),
		]);
		expect(warnings).toEqual([]);
	});

	it("joins every Gemma system message at the front", () => {
		for (const [prompt, expected] of [
			[
				[
					system("a"),
					user("q1"),
					assistant("a1"),
					system("b"),
					user("q2"),
				],
				[system("a\n\nb"), user("q1"), assistant("a1"), user("q2")],
			],
			[
				[system("a"), system("b"), user("hi")],
				[system("a\n\nb"), user("hi")],
			],
			// Leaves two user turns in a row, which the gateway accepts for Gemma.
			[
				[user("q1"), system("a"), user("q2")],
				[system("a"), user("q1"), user("q2")],
			],
		]) {
			expect(
				applyNeonCapabilities("gemma-3-12b", call({ prompt })).options
					.prompt,
			).toEqual(expected);
		}
	});

	it("applies to Gemma ids behind the databricks- prefix", () => {
		const { options } = applyNeonCapabilities(
			"databricks-gemma-3-12b",
			call({
				prompt: [user("q1"), assistant("a1"), system("a"), user("q2")],
			}),
		);

		expect(options.prompt[0]).toEqual(system("a"));
	});

	it("leaves a single leading Gemma system message untouched", () => {
		const options = call({ prompt: [system("a"), user("hi")] });
		expect(applyNeonCapabilities("gemma-3-12b", options).options).toBe(
			options,
		);
	});

	it("sends every system message unchanged to models that accept several", () => {
		const prompt = [
			system("a"),
			user("q1"),
			assistant("a1"),
			system("b"),
			user("q2"),
		];
		for (const id of [
			"llama-4-maverick",
			"qwen3-next-80b-a3b-instruct",
			"glm-5-2",
			"gpt-oss-120b",
			"kimi-k3",
			"claude-opus-4-6",
		]) {
			const options = call({ prompt });
			expect({
				id,
				prompt: applyNeonCapabilities(id, options).options.prompt,
			}).toEqual({ id, prompt });
		}
	});
});
