import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { patchLogDescriptions } from "./log-descriptions.mjs";

const readSpec = () =>
	JSON.parse(
		readFileSync(
			new URL("../spec/neon-openapi.json", import.meta.url),
			"utf8",
		),
	);

describe("log description overrides", () => {
	it("rejects an operation description changed by an upstream spec refresh", () => {
		const spec = readSpec();
		const route = "/projects/{project_id}/branches/{branch_id}/logs/query";
		spec.paths[route].post.description += " Supports a new filter.";

		expect(() => patchLogDescriptions(spec)).toThrow(
			"Upstream OpenAPI log description changed: paths/" +
				route +
				"/post",
		);
	});

	it("rejects changed upstream schema documentation instead of hiding it", () => {
		const spec = readSpec();
		spec.components.schemas.ProjectBranchLogFieldsResponse.properties.fields.description +=
			" Includes a new label.";

		expect(() => patchLogDescriptions(spec)).toThrow(
			"Upstream OpenAPI log description changed: components/schemas/ProjectBranchLogFieldsResponse/properties/fields",
		);
	});
});
