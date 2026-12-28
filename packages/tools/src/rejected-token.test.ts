import { describe, expect, test } from "vitest";
import { createNeonTools } from "./index.js";

/** The Neon API can answer 401 to a valid OAuth token and accept it a moment later. */

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});

const setup = (
	rejectedOnce: string,
	reply: (route: string) => Response,
	tools: ("resources.search" | "migrations.prepare")[],
) => {
	const received: string[] = [];
	return {
		received,
		tools: createNeonTools({
			apiKey: "oauth-token",
			tools,
			fetch: async (input, init) => {
				const request = new Request(input, init);
				const { pathname } = new URL(request.url);
				const route = `${request.method} ${pathname.replace("/api/v2", "")}`;
				const first = !received.includes(route);
				received.push(route);
				return first && route === rejectedOnce
					? json({ message: "Unauthorized" }, 401)
					: reply(route);
			},
		}),
	};
};

describe("a request whose OAuth token is rejected once", () => {
	test("search still lists the shared projects", async () => {
		const shared = "GET /projects/shared";
		const { received, tools } = setup(
			shared,
			(route) => {
				switch (route) {
					case "GET /users/me/organizations":
						return json({ organizations: [] });
					case shared:
						return json({
							projects: [{ id: "p-1", name: "shared-app" }],
							pagination: {},
						});
					case "GET /projects/p-1/branches":
						return json({ branches: [], pagination: {} });
					case "GET /projects/p-1/endpoints":
						return json({ endpoints: [] });
					default:
						return json({ snapshots: [] });
				}
			},
			["resources.search"],
		);

		const { data } = await tools["resources.search"].execute({
			query: "shared",
		});

		expect(data.results.map((result) => result.id)).toEqual([
			"project:p-1",
		]);
		expect(received.filter((route) => route === shared)).toHaveLength(2);
	});

	test("preparing a migration still creates its branch, and deletes it when a later step fails", async () => {
		const create = "POST /projects/p-1/branches";
		const { received, tools } = setup(
			create,
			(route) => {
				if (route === create) {
					return json(
						{
							branch: {
								id: "br-1",
								name: "mcp-migration-1",
								project_id: "p-1",
								parent_id: "br-main",
							},
							operations: [],
						},
						201,
					);
				}
				if (route === "DELETE /projects/p-1/branches/br-1") {
					return json({ branch: { id: "br-1" }, operations: [] });
				}
				return json({ message: "no compute" }, 400);
			},
			["migrations.prepare"],
		);

		await expect(
			tools["migrations.prepare"].execute({
				project_id: "p-1",
				migration_sql: "select 1",
			}),
		).rejects.toThrow("no compute");

		expect(received.filter((route) => route === create)).toHaveLength(2);
		expect(received.at(-1)).toBe("DELETE /projects/p-1/branches/br-1");
	});
});
