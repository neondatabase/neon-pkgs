import { createServer } from "node:http";
import { describe, expect, test } from "vitest";
import { checkFunctionLoad } from "./function-load.js";

const withServer = async (
	answer: { status: number; body: string },
	run: (url: string, paths: string[]) => Promise<void>,
) => {
	const paths: string[] = [];
	const server = createServer((req, res) => {
		paths.push(req.url ?? "");
		res.statusCode = answer.status;
		res.end(answer.body);
	});
	try {
		await new Promise<void>((resolve) => server.listen(0, resolve));
		const address = server.address();
		if (address === null || typeof address === "string") {
			throw new Error("test server has no port");
		}
		await run(`http://localhost:${address.port}/`, paths);
	} finally {
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
	}
};

describe("checkFunctionLoad", () => {
	test("knows a loaded function by Neon's answer to a path of its own", async () => {
		await withServer(
			{ status: 404, body: '{"code":"not_found"}' },
			async (url, paths) => {
				expect(await checkFunctionLoad(url)).toEqual({
					kind: "loaded",
				});
				expect(paths).toEqual(["/__neon/check"]);
			},
		);
	});

	test.each([
		["function_load_failed", "FEED_KEY is not set."],
		["function_unavailable", "the function failed to start"],
	])("returns the reason of %s", async (code, message) => {
		await withServer(
			{ status: 502, body: JSON.stringify({ code, message }) },
			async (url) => {
				expect(await checkFunctionLoad(url)).toEqual({
					kind: "failed",
					error: message,
				});
			},
		);
	});

	test.each([
		[
			402,
			'{"code":"spending_limit_exceeded"}',
			"HTTP 402 (spending_limit_exceeded)",
		],
		[403, "<html>Blocked</html>", "HTTP 403"],
		[404, "function not found", "HTTP 404"],
		[200, "a login page", "HTTP 200"],
	])("doesn't take HTTP %i %s for an answer about the function", async (status, body, said) => {
		await withServer({ status, body }, async (url) => {
			expect(await checkFunctionLoad(url)).toEqual({
				kind: "unknown",
				reason: `${url} answered ${said}`,
			});
		});
	});

	test("names the network error when the function can't be reached", async () => {
		let closed = "";
		await withServer({ status: 200, body: "" }, async (url) => {
			closed = url;
		});

		const load = await checkFunctionLoad(closed);

		expect(load.kind).toBe("unknown");
		expect(load.kind === "unknown" && load.reason).toMatch(
			/could not be reached \(.*ECONNREFUSED/,
		);
	});
});
