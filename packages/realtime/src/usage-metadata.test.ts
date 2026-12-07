import { describe, expect, it } from "vitest";
import {
	clientMetadata,
	normalizeWrapper,
	type RealtimeWrapper,
} from "./usage-metadata.js";

describe("wrapper metadata", () => {
	it.each([
		"durable_streams",
		"tanstack_db",
	] as const)("preserves %s", (wrapper) => {
		expect(normalizeWrapper(wrapper)).toBe(wrapper);
		expect(JSON.parse(clientMetadata(wrapper)).wrapper).toBe(wrapper);
	});
	it.each([
		undefined,
		null,
		"",
		"other",
		"DURABLE_STREAMS",
		{},
		[],
		1,
		true,
	])("omits unsupported wrapper %j without losing SDK metadata", (wrapper) => {
		const metadata = JSON.parse(clientMetadata(wrapper as RealtimeWrapper));
		expect(metadata).toMatchObject({
			sdk: "javascript",
			release_line: "0.2",
		});
		expect(metadata).not.toHaveProperty("wrapper");
	});
});
