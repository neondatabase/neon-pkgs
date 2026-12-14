import { describe, expect, test } from "vitest";
import { createNeonTool } from "./index.js";
import { publishedId } from "./lib/ergonomic/bind.js";
import { toolIds } from "./lib/ergonomic/ids.js";

describe("publishedId", () => {
	test("moves the last path segment in front", () => {
		expect(publishedId("projects.list")).toBe("list_projects");
		expect(publishedId("projects.createAndConnect")).toBe(
			"create_and_connect_projects",
		);
		expect(publishedId("branches.createAndConnect")).toBe(
			"create_and_connect_branches",
		);
		expect(publishedId("postgres.roles.resetPassword")).toBe(
			"reset_password_postgres_roles",
		);
		expect(publishedId("logs.loki.queryRange")).toBe(
			"query_range_logs_loki",
		);
		expect(publishedId("user.me")).toBe("me_user");
		expect(publishedId("regions.list")).toBe("list_regions");
		expect(publishedId("functions.customDomains.list")).toBe(
			"list_functions_custom_domains",
		);
		expect(publishedId("functions.customDomains.register")).toBe(
			"register_functions_custom_domains",
		);
		expect(publishedId("functions.customDomains.delete")).toBe(
			"delete_functions_custom_domains",
		);
		expect(publishedId("triggers.list")).toBe("list_triggers");
		expect(publishedId("triggers.create")).toBe("create_triggers");
		expect(publishedId("credentials.rotate")).toBe("rotate_credentials");
	});

	test("every catalog tool publishes publishedId(selector)", () => {
		for (const id of toolIds) {
			expect(createNeonTool(id, { apiKey: "test-key" }).id).toBe(
				publishedId(id),
			);
		}
	});
});
