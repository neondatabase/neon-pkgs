import { describe, expect, test } from "vitest";
import { parseProductRegions } from "./product_regions.js";

const PAGE = `## Regions

| Region | Name |
| :- | :- |

## Product availability

| Region | Postgres | Functions | Realtime |
| :- | :-: | :-: | :-: |
| \`aws-us-east-2\` (Ohio) | ✅ | ✅ | ✅ |
| \`aws-us-west-2\` (Oregon) | ✅ | ✅ | — |
| \`aws-eu-central-1\` (Frankfurt) | ✅ | — | ✅ |
`;

describe("parseProductRegions", () => {
	const availability = PAGE.slice(PAGE.indexOf("## Product"));

	test("reads the regions of one product", () => {
		expect(parseProductRegions(availability, "Realtime")).toEqual([
			"aws-us-east-2",
			"aws-eu-central-1",
		]);
	});

	test("finds the table when another one starts with Region", () => {
		expect(parseProductRegions(PAGE, "Realtime")).toEqual([
			"aws-us-east-2",
			"aws-eu-central-1",
		]);
	});

	test("knows nothing when the page has no such column or no region", () => {
		expect(parseProductRegions(availability, "Search")).toBeUndefined();
		expect(parseProductRegions("# Not found", "Realtime")).toBeUndefined();
		expect(
			parseProductRegions(availability.replace(/✅/g, "yes"), "Realtime"),
		).toBeUndefined();
	});
});
