import { afterEach, describe, expect, test, vi } from "vitest";
import { isBrowserPage } from "./browser";

afterEach(() => {
	vi.unstubAllGlobals();
});

const stub = (globals: Record<string, unknown>) => {
	for (const [name, value] of Object.entries(globals))
		vi.stubGlobal(name, value);
};

describe("isBrowserPage", () => {
	test("is true where window is the global object and has a document", () => {
		stub({ window: globalThis, document: {} });
		expect(isBrowserPage()).toBe(true);
	});

	test.each<[string, Record<string, unknown>]>([
		["Node.js", {}],
		[
			"a runtime with location and no window",
			{ location: new URL("https://a.example") },
		],
		[
			"a worker with self and WorkerGlobalScope",
			{
				self: globalThis,
				WorkerGlobalScope: function WorkerGlobalScope() {},
			},
		],
		[
			"Deno with a window and a document",
			{ Deno: {}, window: globalThis, document: {} },
		],
		["Bun", { Bun: {} }],
		[
			"React Native, which has a window and no document",
			{ window: globalThis },
		],
		["a document without a window", { document: {} }],
		[
			"a window that is not the global object",
			{ window: {}, document: {} },
		],
	])("is false in %s", (_, globals) => {
		stub(globals);
		expect(isBrowserPage()).toBe(false);
	});
});
