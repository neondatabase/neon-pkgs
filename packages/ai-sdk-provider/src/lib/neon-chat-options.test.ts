import { expect, expectTypeOf, it } from "vitest";
import { type NeonKnownModelId, neon } from "../index.js";
import { NEON_MODELS_DEV_IDS } from "./neon-chat-options.js";

it("keeps retired ids usable as migration keys outside the current catalog", () => {
	const replacements: Partial<Record<NeonKnownModelId, NeonKnownModelId>> = {
		"gemini-3-6-flash": "gemini-3-8-flash",
		"gpt-5": "gpt-5-4",
		"gpt-5-mini": "gpt-5-4-mini",
		"gpt-5-nano": "gpt-5-4-nano",
	};
	const stored: NeonKnownModelId = "gpt-5-mini";
	expect(neon(replacements[stored] ?? stored).modelId).toBe("gpt-5-4-mini");
	for (const id of Object.keys(replacements)) {
		expect(NEON_MODELS_DEV_IDS).not.toContain(id);
	}
});

it("suggests only catalog ids while accepting arbitrary strings", () => {
	type Suggestions = Extract<Parameters<typeof neon>[0], NeonKnownModelId>;
	expectTypeOf<Suggestions>().toEqualTypeOf<
		(typeof NEON_MODELS_DEV_IDS)[number]
	>();
	expectTypeOf<string>().not.toExtend<NeonKnownModelId>();
	expect(neon("future-model").modelId).toBe("future-model");
});
