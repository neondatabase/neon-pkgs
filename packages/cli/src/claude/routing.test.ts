import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
} from "vitest";

import { capRouteModels, prepareSmartRouting } from "./routing.js";

const TOKEN = "nt_live_routingtoken_secret";

/** A handler's answer that never comes. */
const HANG = "hang";

type Handler = (
	url: URL,
	body: unknown,
) => { status: number; body: unknown } | typeof HANG | undefined;

let handler: Handler;
let received: {
	method: string;
	url: string;
	headers: IncomingHttpHeaders;
	body: unknown;
}[];
let server: Server;
let base: string;

beforeAll(async () => {
	server = createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (c: Buffer) => chunks.push(c));
		req.on("end", () => {
			const text = Buffer.concat(chunks).toString();
			const body: unknown = text ? JSON.parse(text) : undefined;
			received.push({
				method: req.method ?? "",
				url: req.url ?? "",
				headers: req.headers,
				body,
			});
			const answer = handler(new URL(req.url ?? "/", base), body) ?? {
				status: 404,
				body: "404 page not found",
			};
			if (answer === HANG) return;
			res.writeHead(answer.status, {
				"content-type": "application/json",
			});
			res.end(
				typeof answer.body === "string"
					? answer.body
					: JSON.stringify(answer.body),
			);
		});
	});
	await new Promise<void>((resolve) =>
		server.listen(0, "127.0.0.1", resolve),
	);
	base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
	server.closeAllConnections();
	await new Promise((resolve) => server.close(resolve));
});

const model = (id: string, enabled = true) => ({ type: "model", id, enabled });

const catalog =
	(
		pages: ReturnType<typeof model>[][],
		validate?: (body: unknown) => { status: number; body: unknown },
	): Handler =>
	(url, body) => {
		if (url.pathname === "/anthropic/v1/models") {
			const after = url.searchParams.get("after_id");
			const index = after
				? pages.findIndex((page) => page.at(-1)?.id === after) + 1
				: 0;
			const page = pages[index];
			return {
				status: 200,
				body: {
					data: page,
					has_more: index < pages.length - 1,
					last_id: page.at(-1)?.id,
				},
			};
		}
		if (url.pathname === "/ai-gateway/routing/v1/routes:validate") {
			if (validate) return validate(body);
			const options = (body as { route_options: unknown[] })
				.route_options;
			return {
				status: 200,
				body: { eligible_route_options: options, is_supported: true },
			};
		}
		return undefined;
	};

beforeEach(() => {
	received = [];
});

const prepare = () =>
	prepareSmartRouting({ baseUrl: base, token: TOKEN, routerName: "stable" });

describe("capRouteModels", () => {
	test("keeps catalog order at or under the cap", () => {
		const models = ["gpt-1", "claude-a", "gemini-b"];
		expect(capRouteModels(models)).toEqual(models);
	});

	test("over the cap, keeps claude-* first, then catalog order", () => {
		const others = Array.from({ length: 130 }, (_, i) => `gpt-${i}`);
		const capped = capRouteModels([
			...others.slice(0, 5),
			"claude-x",
			...others.slice(5),
			"claude-y",
		]);
		expect(capped).toHaveLength(128);
		expect(capped.slice(0, 3)).toEqual(["claude-x", "claude-y", "gpt-0"]);
		expect(capped.at(-1)).toBe("gpt-125");
	});
});

describe("prepareSmartRouting", () => {
	test("pages the catalog, keeps enabled models, and validates them", async () => {
		handler = catalog([
			[model("claude-sonnet-5-5"), model("old-model", false)],
			[model("gpt-6-2-astra"), model("claude-sonnet-5-5")],
		]);
		expect(await prepare()).toEqual({
			models: ["claude-sonnet-5-5", "gpt-6-2-astra"],
			pricing: {},
		});

		const [first, second, validate] = received;
		expect(first.url).toBe("/anthropic/v1/models?limit=1000");
		expect(second.url).toBe(
			"/anthropic/v1/models?limit=1000&after_id=old-model",
		);
		expect(first.headers.authorization).toBe(`Bearer ${TOKEN}`);
		expect(first.headers["user-agent"]).toMatch(
			/^neon-cli\/\S+ \(neon-claude\)$/,
		);
		expect(validate.method).toBe("POST");
		expect(validate.url).toBe("/ai-gateway/routing/v1/routes:validate");
		expect(validate.headers.authorization).toBe(`Bearer ${TOKEN}`);
		expect(validate.body).toEqual({
			route_options: [
				{ model: "claude-sonnet-5-5", harness: "claude" },
				{ model: "gpt-6-2-astra", harness: "claude" },
			],
			route_selector: { router_name: "stable" },
		});
	});

	test("uses only the eligible options", async () => {
		handler = catalog([[model("a"), model("b"), model("c")]], () => ({
			status: 200,
			body: {
				eligible_route_options: [
					{ model: "a", harness: "claude" },
					{ model: "c", harness: "claude" },
				],
				is_supported: true,
			},
		}));
		expect(await prepare()).toEqual({ models: ["a", "c"], pricing: {} });
	});

	test("captures each enabled model's pricing for the spend estimates", async () => {
		const priced = (id: string, pricing: unknown, enabled = true) => ({
			...model(id, enabled),
			pricing,
		});
		const sonnet = { prompt: "0.000002", completion: "0.00001" };
		handler = catalog([
			[
				priced("claude-sonnet-5-5", sonnet),
				priced("gpt-6-1-terra", { prompt: "0.000001" }),
				priced("old-model", { prompt: "1" }, false),
				priced("no-pricing", "n/a"),
			],
		]);
		expect(await prepare()).toEqual({
			models: ["claude-sonnet-5-5", "gpt-6-1-terra", "no-pricing"],
			pricing: {
				"claude-sonnet-5-5": sonnet,
				"gpt-6-1-terra": { prompt: "0.000001" },
			},
		});
	});

	test.for([
		[
			"404",
			{ status: 404, body: "404 page not found" },
			"smart routing isn't available for this account (HTTP 404)",
		],
		[
			"400",
			{
				status: 400,
				body: {
					error: { message: "no routable models in route_options" },
				},
			},
			"the gateway rejected the model list (HTTP 400: no routable models in route_options)",
		],
		["429", { status: 429, body: {} }, "routes:validate failed (HTTP 429)"],
		[
			"unsupported",
			{
				status: 200,
				body: {
					eligible_route_options: [
						{ model: "a", harness: "claude" },
						{ model: "b", harness: "claude" },
					],
					is_supported: false,
				},
			},
			"the router does not support this model list",
		],
		[
			"one eligible",
			{
				status: 200,
				body: {
					eligible_route_options: [{ model: "a", harness: "claude" }],
					is_supported: true,
				},
			},
			"only 1 model is eligible for routing",
		],
		[
			"malformed",
			{ status: 200, body: { nope: true } },
			"routes:validate returned an unexpected response",
		],
	] as const)("validate %s is unavailable", async ([, answer, reason]) => {
		handler = catalog([[model("a"), model("b")]], () => answer);
		expect(await prepare()).toEqual({ unavailable: reason });
	});

	test("fewer than 2 enabled models skips validate", async () => {
		handler = catalog([[model("a"), model("b", false)]]);
		expect(await prepare()).toEqual({
			unavailable: "only 1 model is enabled on the gateway",
		});
		expect(received.map((r) => r.url)).toEqual([
			"/anthropic/v1/models?limit=1000",
		]);
	});

	test("a failed model listing is unavailable", async () => {
		handler = () => ({ status: 401, body: { error: { message: "bad" } } });
		expect(await prepare()).toEqual({
			unavailable: "listing models failed (HTTP 401: bad)",
		});
	});

	test("an unreachable gateway is unavailable and never shows the token", async () => {
		const result = await prepareSmartRouting({
			baseUrl: "http://127.0.0.1:1",
			token: TOKEN,
			routerName: "stable",
		});
		expect(result).toEqual({
			unavailable: expect.stringMatching(/^listing models failed/),
		});
		expect(JSON.stringify(result)).not.toContain(TOKEN);
	});
});

describe("the discovery budget (M5)", () => {
	const listing = (url: URL) =>
		url.pathname === "/anthropic/v1/models"
			? {
					status: 200,
					body: { data: [model("a"), model("b")], has_more: false },
				}
			: HANG;

	test("one budget for all of discovery: a hung validate times out", async () => {
		handler = listing;
		const started = Date.now();
		expect(
			await prepareSmartRouting({
				baseUrl: base,
				token: TOKEN,
				routerName: "stable",
				budgetMs: 300,
			}),
		).toEqual({ unavailable: "routes:validate failed (timed out)" });
		expect(Date.now() - started).toBeLessThan(2000);
	});

	test("Ctrl+C aborts discovery through the signal", async () => {
		handler = () => HANG;
		const controller = new AbortController();
		setTimeout(() => controller.abort(), 100);
		expect(
			await prepareSmartRouting({
				baseUrl: base,
				token: TOKEN,
				routerName: "stable",
				signal: controller.signal,
			}),
		).toEqual({ unavailable: "listing models failed (interrupted)" });
	});
});
