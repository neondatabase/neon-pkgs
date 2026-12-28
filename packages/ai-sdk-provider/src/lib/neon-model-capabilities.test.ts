import { describe, expect, it } from "vitest";
import {
	getNeonModelCapabilities,
	getNeonModelRoute,
} from "./neon-model-capabilities.js";

describe("getNeonModelRoute", () => {
	it("routes Anthropic and OpenAI models to their native endpoints", () => {
		expect(getNeonModelRoute("claude-opus-4-8")).toBe("anthropic");
		expect(getNeonModelRoute("claude-haiku-4-5")).toBe("anthropic");
		expect(getNeonModelRoute("claude-fable-5-2")).toBe("anthropic");
		expect(getNeonModelRoute("gpt-5")).toBe("openai");
		expect(getNeonModelRoute("gpt-5-mini")).toBe("openai");
		expect(getNeonModelRoute("gpt-5-3-codex")).toBe("openai");
		expect(getNeonModelRoute("gpt-6-1-terra")).toBe("openai");
	});

	it("falls back to the unified MLflow endpoint for everything else", () => {
		// Gemini is routed to MLflow because its native endpoint cannot stream.
		expect(getNeonModelRoute("gemini-3-flash")).toBe("mlflow");
		expect(getNeonModelRoute("gemini-4-carbon")).toBe("mlflow");
		expect(getNeonModelRoute("gemini-3-1-flash-image")).toBe("mlflow");
		expect(getNeonModelRoute("gemini-3-pro-image")).toBe("mlflow");
		expect(getNeonModelRoute("gemini-nano-banana-2-1")).toBe("mlflow");
		expect(getNeonModelRoute("llama-4-maverick")).toBe("mlflow");
		expect(getNeonModelRoute("qwen35-122b-a10b")).toBe("mlflow");
		// gpt-oss is open-weight and served on the unified endpoint, not Responses.
		expect(getNeonModelRoute("gpt-oss-120b")).toBe("mlflow");
	});

	it("routes the legacy databricks- prefixed ids identically", () => {
		// The gateway accepts both id forms; routing matches on the id substring,
		// so the prefixed and canonical forms must resolve to the same endpoint.
		const pairs: Array<[string, string]> = [
			["claude-haiku-4-5", "databricks-claude-haiku-4-5"],
			["gpt-5", "databricks-gpt-5"],
			["gpt-5-3-codex", "databricks-gpt-5-3-codex"],
			["gemini-3-flash", "databricks-gemini-3-flash"],
			["gpt-oss-120b", "databricks-gpt-oss-120b"],
		];
		for (const [canonical, prefixed] of pairs) {
			expect(getNeonModelRoute(prefixed)).toBe(
				getNeonModelRoute(canonical),
			);
		}
	});
});

describe("getNeonModelCapabilities", () => {
	it("marks Anthropic models correctly", () => {
		const caps = getNeonModelCapabilities("claude-haiku-4-5");
		expect(caps.family).toBe("anthropic");
		expect(caps.supportsPenalties).toBe(false);
		expect(caps.supportsSeed).toBe(false);
		expect(caps.temperatureTopPMutuallyExclusive).toBe(true);
		expect(caps.supportsReasoningEffort).toBe(false);
	});

	it("marks plain GPT-5 reasoning models without temperature/topP support", () => {
		const caps = getNeonModelCapabilities("gpt-5-mini");
		expect(caps.family).toBe("openai");
		expect(caps.supportsTemperature).toBe(false);
		expect(caps.supportsTopP).toBe(false);
	});

	it("keeps temperature for gpt-5.1+ models", () => {
		const caps = getNeonModelCapabilities("gpt-5-1");
		expect(caps.supportsTemperature).toBe(true);
		expect(caps.supportsTopP).toBe(true);
	});

	it("marks the measured gpt-6 ids without temperature or topP support", () => {
		for (const id of [
			"gpt-6-astra",
			"gpt-6-sol",
			"gpt-6-luna",
			"gpt-6-1-sol",
			"gpt-6-1-terra",
			"gpt-6-2-astra",
			"gpt-6-2-sol",
			"gpt-6-3-astra",
		]) {
			const caps = getNeonModelCapabilities(id);
			expect(caps.family).toBe("openai");
			expect(caps.supportsTemperature).toBe(false);
			expect(caps.supportsTopP).toBe(false);
		}
	});

	it("does not inherit the measured gpt-6 restrictions onto other gpt-6 ids", () => {
		const caps = getNeonModelCapabilities("gpt-6-future");
		expect(caps.family).toBe("other");
		expect(caps.supportsTemperature).toBe(true);
	});

	it("marks Meta models without penalties/seed support", () => {
		const caps = getNeonModelCapabilities("llama-4-maverick");
		expect(caps.family).toBe("meta");
		expect(caps.supportsPenalties).toBe(false);
		expect(caps.supportsSeed).toBe(false);
	});

	// Measured against a live gateway branch: 4.1/4.5/4.6 accept temperature and
	// top_p, 4.7 onward reject both with "does not support the temperature
	// parameter".
	it("keeps sampling params for Claude 4.6 and earlier", () => {
		for (const id of [
			"claude-haiku-4-5",
			"claude-opus-4-1",
			"claude-opus-4-6",
			"claude-sonnet-4-6",
		]) {
			const caps = getNeonModelCapabilities(id);
			expect({
				id,
				temperature: caps.supportsTemperature,
				topP: caps.supportsTopP,
			}).toEqual({ id, temperature: true, topP: true });
		}
	});

	it("drops sampling params from Claude 4.7 onward", () => {
		for (const id of [
			"claude-opus-4-7",
			"claude-opus-4-8",
			"claude-opus-5",
			"claude-sonnet-5",
			"claude-fable-5",
			"claude-fable-5-1",
			"claude-fable-5-2",
			"claude-haiku-5-5",
			"claude-opus-5-5",
			"claude-sonnet-5-5",
			"claude-opus-5-6",
			"claude-sonnet-5-6",
		]) {
			const caps = getNeonModelCapabilities(id);
			expect({
				id,
				temperature: caps.supportsTemperature,
				topP: caps.supportsTopP,
			}).toEqual({ id, temperature: false, topP: false });
		}
	});

	it("treats an unparseable Claude id as new rather than permissive", () => {
		// Dropping a supported parameter costs a warning; claiming an unsupported
		// one costs a 400, so the unknown case must fall on the strict side. The
		// match is anchored so a partially parseable id cannot borrow its leading
		// digits and be read as an old model.
		for (const id of [
			"claude-something-unreleased",
			"claude-opus-4-beta",
			"claude-opus-4.7",
			"claude-opus-4x",
		]) {
			expect({
				id,
				temperature: getNeonModelCapabilities(id).supportsTemperature,
			}).toEqual({
				id,
				temperature: false,
			});
		}
	});

	// Every MLflow-routed family except the older Gemini models rejects
	// penalties, most with `parameter "frequency_penalty" must be equal to 0`;
	// grok and deepseek return a generic rejection instead.
	it("drops penalties for every unified-endpoint family that rejects them", () => {
		for (const id of [
			"gpt-oss-20b",
			"gpt-oss-120b",
			"qwen35-122b-a10b",
			"qwen3-next-80b-a3b-instruct",
			"gemma-3-12b",
			"glm-5-2",
			"glm-5-3",
			"glm-5-4",
			"kimi-k3",
			"kimi-k3-1-pro",
			"kimi-k3-1-pro-fast",
			"grok-4-6",
			"grok-4-7",
			"deepseek-v4-1-flash",
			"deepseek-v4-1-flash-1214-fast",
		]) {
			expect({
				id,
				penalties: getNeonModelCapabilities(id).supportsPenalties,
			}).toEqual({
				id,
				penalties: false,
			});
		}
	});

	it("keeps sampling, seed, and stop for grok and deepseek", () => {
		for (const id of ["grok-4-6", "grok-4-7", "deepseek-v4-1-flash"]) {
			const caps = getNeonModelCapabilities(id);
			expect({
				id,
				temperature: caps.supportsTemperature,
				topP: caps.supportsTopP,
				seed: caps.supportsSeed,
				stop: caps.supportsStopSequences,
			}).toEqual({
				id,
				temperature: true,
				topP: true,
				seed: true,
				stop: true,
			});
		}
	});

	it("keeps penalties for the older Gemini models that accept them", () => {
		for (const id of [
			"gemini-3-flash",
			"gemini-3-5-flash",
			"gemini-3-1-pro",
			"gemini-3-1-flash-lite",
		]) {
			expect({
				id,
				penalties: getNeonModelCapabilities(id).supportsPenalties,
			}).toEqual({ id, penalties: true });
		}
	});

	it("drops penalties for the newer Gemini models that reject them", () => {
		// Measured, not derived: gemini-3-1-flash-lite accepts penalties and
		// gemini-3-5-flash-lite does not, so neither the version nor the -lite
		// suffix predicts this.
		for (const id of [
			"gemini-3-1-flash-image",
			"gemini-3-5-flash-lite",
			"gemini-3-6-flash",
			"databricks-gemini-3-6-flash",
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
		]) {
			expect({
				id,
				penalties: getNeonModelCapabilities(id).supportsPenalties,
			}).toEqual({ id, penalties: false });
		}
	});

	// Substring matching would hand a measured restriction to any future id that
	// merely starts the same way, which is exactly how the blanket Gemini rule
	// got gemini-3-6-flash wrong.
	it("matches the strict Gemini ids exactly, not by prefix", () => {
		for (const id of [
			"gemini-3-6-flash-lite",
			"gemini-3-5-flash-lite-preview",
		]) {
			expect({
				id,
				penalties: getNeonModelCapabilities(id).supportsPenalties,
				temperature: getNeonModelCapabilities(id).supportsTemperature,
			}).toEqual({ id, penalties: true, temperature: true });
		}
	});

	// The gateway maps reasoning_effort onto Gemini 3's thinking config, so dropping
	// it cost callers control they were being billed for either way.
	it("forwards reasoningEffort to Gemini", () => {
		for (const id of [
			"gemini-3-flash",
			"gemini-3-6-flash",
			"gemini-4-argon",
			"gemini-4-carbon",
			"gemini-4-neon",
		]) {
			expect({
				id,
				effort: getNeonModelCapabilities(id).supportsReasoningEffort,
			}).toEqual({ id, effort: true });
		}
	});

	it("drops reasoningEffort for the Gemini ids that reject it", () => {
		for (const id of [
			"gemini-4-hydrogen",
			"gemini-helium",
			"gemini-nano-banana-2-1",
			"gemini-nano-banana-3",
			"databricks-gemini-nano-banana-3",
		]) {
			expect({
				id,
				effort: getNeonModelCapabilities(id).supportsReasoningEffort,
			}).toEqual({ id, effort: false });
		}
	});

	// gpt-5-5-pro reads as version 5.5 to the minor-version rule, so it was told
	// it takes sampling parameters. The Responses API answers
	// `Unsupported parameter: temperature`.
	it("keeps gpt-5-5-pro out of the minor-version sampling rule", () => {
		const pro = getNeonModelCapabilities("gpt-5-5-pro");
		expect({
			temperature: pro.supportsTemperature,
			topP: pro.supportsTopP,
		}).toEqual({
			temperature: false,
			topP: false,
		});

		// Its siblings on the same rule are unaffected.
		expect(getNeonModelCapabilities("gpt-5-4").supportsTemperature).toBe(
			true,
		);
		expect(getNeonModelCapabilities("gpt-5-1").supportsTemperature).toBe(
			true,
		);
	});

	it("applies the strict Gemini rules through the databricks- prefix", () => {
		const prefixed = getNeonModelCapabilities(
			"databricks-gemini-3-6-flash",
		);

		expect({
			penalties: prefixed.supportsPenalties,
			temperature: prefixed.supportsTemperature,
			topP: prefixed.supportsTopP,
		}).toEqual({ penalties: false, temperature: false, topP: false });
	});

	it("drops temperature and topP for the measured strict Gemini ids", () => {
		for (const id of [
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
		]) {
			const strict = getNeonModelCapabilities(id);
			expect({
				id,
				temperature: strict.supportsTemperature,
				topP: strict.supportsTopP,
			}).toEqual({ id, temperature: false, topP: false });
		}

		for (const id of [
			"gemini-3-5-flash-lite",
			"gemini-3-1-flash-image",
			"gemini-3-pro-image",
		]) {
			const lenient = getNeonModelCapabilities(id);
			expect({
				id,
				temperature: lenient.supportsTemperature,
				topP: lenient.supportsTopP,
			}).toEqual({ id, temperature: true, topP: true });
		}
	});

	it("drops seed for gemini-nano-banana-3 only among Gemini models", () => {
		expect(
			getNeonModelCapabilities("gemini-nano-banana-3").supportsSeed,
		).toBe(false);
		expect(
			getNeonModelCapabilities("databricks-gemini-nano-banana-3")
				.supportsSeed,
		).toBe(false);
		for (const id of ["gemini-nano-banana-2-1", "gemini-helium"]) {
			expect({
				id,
				seed: getNeonModelCapabilities(id).supportsSeed,
			}).toEqual({ id, seed: true });
		}
	});

	it("separates seed and stop support across the unified families", () => {
		// gpt-oss rejects both; qwen and gemma reject seed only; glm accepts both.
		expect(getNeonModelCapabilities("gpt-oss-20b").supportsSeed).toBe(
			false,
		);
		expect(
			getNeonModelCapabilities("gpt-oss-20b").supportsStopSequences,
		).toBe(false);
		expect(getNeonModelCapabilities("qwen35-122b-a10b").supportsSeed).toBe(
			false,
		);
		expect(
			getNeonModelCapabilities("qwen35-122b-a10b").supportsStopSequences,
		).toBe(true);
		expect(getNeonModelCapabilities("glm-5-2").supportsSeed).toBe(true);
		expect(getNeonModelCapabilities("glm-5-2").supportsStopSequences).toBe(
			true,
		);
	});

	it("drops sampling and penalties for amazon-ergo-1-0, and keeps seed, stop, and reasoningEffort", () => {
		for (const id of ["amazon-ergo-1-0", "databricks-amazon-ergo-1-0"]) {
			expect({ id, ...getNeonModelCapabilities(id) }).toEqual({
				id,
				family: "other",
				supportsTemperature: false,
				supportsTopP: false,
				temperatureTopPMutuallyExclusive: false,
				supportsPenalties: false,
				supportsSeed: true,
				supportsStopSequences: true,
				supportsReasoningEffort: true,
			});
		}
	});

	it("flags an unrecognised Claude id so the warning can hedge", () => {
		// The id shape from Anthropic's own docs, which `(string & {})` accepts.
		expect(
			getNeonModelCapabilities("claude-3-5-sonnet-20241022")
				.claudeSamplingUnrecognized,
		).toBe(true);
		expect(
			getNeonModelCapabilities("claude-opus-5")
				.claudeSamplingUnrecognized,
		).toBeUndefined();
	});

	it("is permissive for a genuinely unknown model", () => {
		const caps = getNeonModelCapabilities("some-future-model-v1");
		expect(caps.family).toBe("other");
		expect(caps.supportsPenalties).toBe(true);
		expect(caps.supportsReasoningEffort).toBe(true);
	});

	it("detects capabilities identically for legacy databricks- prefixed ids", () => {
		const ids = [
			"claude-haiku-4-5",
			"gpt-5-mini",
			"gpt-5-1",
			"gpt-6-astra",
			"gemini-3-flash",
			"gemini-4-argon",
			"gemini-4-carbon",
			"llama-4-maverick",
			"qwen35-122b-a10b",
		];
		for (const id of ids) {
			expect(getNeonModelCapabilities(`databricks-${id}`)).toEqual(
				getNeonModelCapabilities(id),
			);
		}
	});
});
