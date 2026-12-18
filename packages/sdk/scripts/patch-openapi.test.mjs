import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { patchOpenApi } from "./patch-openapi.mjs";

const readSpec = () =>
	JSON.parse(
		readFileSync(
			new URL("../spec/neon-openapi.json", import.meta.url),
			"utf8",
		),
	);

describe("OpenAPI generator patches", () => {
	it("describes only supported role inputs and preserves the nonempty update constraint", () => {
		const spec = readSpec();
		patchOpenApi(spec);
		const { RoleCreateRequest, RoleUpdateRequest } = spec.components.schemas;
		for (const request of [RoleCreateRequest, RoleUpdateRequest]) {
			expect(request.properties.role.description).not.toMatch(
				/membership_roles|attributes/,
			);
		}
		expect(RoleUpdateRequest.properties.role.required).toEqual(["type"]);
	});

	it("applies current log guidance to an unchanged upstream snapshot", () => {
		const spec = readSpec();
		patchOpenApi(spec);

		expect(
			spec.paths["/projects/{project_id}/branches/{branch_id}/logs/query"]
				.post.description,
		).toContain("This endpoint currently rejects\n`minimum_severity`");
		expect(
			spec.components.schemas.ProjectBranchLogSeverity.description,
		).toContain("The API currently rejects the `minimum_severity` filter");
		expect(
			spec.components.schemas.ProjectBranchLogFieldsResponse.properties
				.fields.description,
		).toContain("does not enumerate every stored log attribute");
	});

	it("rejects an operation description changed by an upstream spec refresh", () => {
		const spec = readSpec();
		const route = "/projects/{project_id}/branches/{branch_id}/logs/query";
		spec.paths[route].post.description += " Supports a new filter.";

		expect(() => patchOpenApi(spec)).toThrow(
			"Upstream OpenAPI description changed: paths/" +
				route +
				"/post",
		);
	});

	it("rejects changed upstream schema documentation instead of hiding it", () => {
		const spec = readSpec();
		spec.components.schemas.ProjectBranchLogSeverity.description +=
			" Supports a new severity.";

		expect(() => patchOpenApi(spec)).toThrow(
			"Upstream OpenAPI description changed: components/schemas/ProjectBranchLogSeverity",
		);
	});
});
