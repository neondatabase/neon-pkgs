import { describe, expect, it } from "vitest";
import { createNeonClient } from "../client.js";

describe("branch logs", () => {
	it("returns one bounded Loki response without following a cursor", async () => {
		const requests: Request[] = [];
		const body = {
			status: "success",
			data: {
				resultType: "streams",
				result: [
					{ stream: {}, values: [["1700000000000000000", "a"]] },
				],
			},
		};
		const neon = createNeonClient({
			apiKey: "test",
			retries: 0,
			fetch: async (input, init) => {
				requests.push(new Request(input, init));
				return Response.json(body);
			},
		});
		const { data, error } = await neon.logs.loki.queryRange({
			projectId: "p-1",
			branchId: "br-1",
			query: "{}",
			limit: 1,
		});
		expect(error).toBeUndefined();
		expect(data).toEqual(body);
		expect(requests).toHaveLength(1);
		expect(new URL(requests[0].url).searchParams.get("limit")).toBe("1");
	});

	it("preserves label-discovery availability failures", async () => {
		const neon = createNeonClient({
			apiKey: "test",
			retries: 0,
			fetch: async () =>
				Response.json({ message: "logs unavailable" }, { status: 404 }),
		});
		const { data, error } = await neon.logs.loki.labels({
			projectId: "p-1",
			branchId: "br-1",
		});
		expect(data).toBeUndefined();
		expect(error?.kind).toBe("not_found");
	});
});
