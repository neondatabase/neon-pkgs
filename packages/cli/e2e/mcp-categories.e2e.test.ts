import { describe, expect, it } from "vitest";

import { NEON_MCP_CATEGORIES } from "../src/mcp/install.js";

describe("neon mcp --category against mcp.neon.tech", () => {
	it("accepts exactly the categories the server serves", async () => {
		const response = await fetch(
			"https://mcp.neon.tech/.well-known/oauth-authorization-server",
		);
		expect(response.status).toBe(200);
		const metadata: unknown = await response.json();
		if (
			typeof metadata !== "object" ||
			metadata === null ||
			!("x-neon-scope-categories" in metadata)
		) {
			throw new Error(
				`mcp.neon.tech metadata has no x-neon-scope-categories: ${JSON.stringify(metadata)}`,
			);
		}
		expect(
			[...NEON_MCP_CATEGORIES],
			"update NEON_MCP_CATEGORIES in packages/cli/src/mcp/install.ts and the README --category list",
		).toEqual(metadata["x-neon-scope-categories"]);
	});
});
