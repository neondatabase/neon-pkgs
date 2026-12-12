import { NeonAuthError } from "@neon/sdk";
import { describe, expect, test, vi } from "vitest";
import { createNeonTools } from "./index.js";

const fullStatus = {
	spending_limit_cents: 10000,
	spending_limit_enabled: true,
	current_usage_cents: 10042,
	usage_observed_at: "2026-11-25T09:00:00Z",
	invoice_period_id: "current-open-invoice",
	status: "reached",
	enforcement_status: "pending",
	generation: 14,
	period_ends_at: "2026-12-01T00:00:00Z",
	monitoring_delay: "1-2 hours",
	warning:
		"Observed usage has reached the spending limit; suspension is being applied.",
};

const additiveStatus = {
	...fullStatus,
	status: "new_server_state",
	enforcement_status: "awaiting_target",
};

const setup = (response: object = fullStatus, status = 200) => {
	const requests: Request[] = [];
	const tools = createNeonTools({
		apiKey: "test-key",
		baseUrl: "https://example.test/api/v2",
		tools: [
			"organizations.spendingLimit.get",
			"organizations.spendingLimit.set",
			"organizations.spendingLimit.disable",
		],
		fetch: async (input, init) => {
			requests.push(new Request(input, init));
			return new Response(JSON.stringify(response), {
				status,
				headers: { "content-type": "application/json" },
			});
		},
	});
	return { requests, tools };
};

describe("organization spending limits", () => {
	test("uses the authenticated SDK transport and preserves every status field", async () => {
		const { tools, requests } = setup();
		const { data } = await tools["organizations.spendingLimit.get"].execute(
			{ org_id: "org-1" },
		);
		expect(data).toMatchObject(fullStatus);
		expect(requests).toHaveLength(1);
		expect(requests[0].url).toBe(
			"https://example.test/api/v2/organizations/org-1/billing/spending_limit",
		);
		expect(requests[0].headers.get("authorization")).toBe(
			"Bearer test-key",
		);
		expect(data.notice).toContain("Storage charges continue");
		expect(data.notice).toContain("first UTC calendar day");
		expect(data.notice).toContain(
			"An existing unexpired block stays reached while usage is unavailable.",
		);
	});

	test("does not invent status for a legacy notification-only response", async () => {
		const { tools } = setup({ spending_limit_cents: 10000 });
		const { data } = await tools["organizations.spendingLimit.get"].execute(
			{ org_id: "org-1" },
		);
		expect(data).not.toHaveProperty("spending_limit_enabled");
		expect(data).not.toHaveProperty("status");
		expect(data).not.toHaveProperty("enforcement_status");
		expect(data).not.toHaveProperty("current_usage_cents");
		expect(data.notice).toContain("unavailable or unsupported");
	});

	test("preserves additive GET status strings and the backend warning", async () => {
		const { tools, requests } = setup(additiveStatus);
		const { data } = await tools["organizations.spendingLimit.get"].execute(
			{ org_id: "org-1" },
		);
		expect(data).toMatchObject(additiveStatus);
		expect(requests.map((request) => request.method)).toEqual(["GET"]);
	});

	test("preserves a successful PUT and its warning with additive status strings", async () => {
		const { tools, requests } = setup(additiveStatus);
		const { data } = await tools["organizations.spendingLimit.set"].execute(
			{
				org_id: "org-1",
				spending_limit_cents: 10000,
				spending_limit_enabled: true,
			},
		);
		expect(data).toMatchObject(additiveStatus);
		expect(data.notice).toContain("Configuration accepted");
		expect(requests.map((request) => request.method)).toEqual(["PUT"]);
	});

	test("retains a reached limit with null usage instead of fabricating zero or clearing the block", async () => {
		const { tools } = setup({
			...fullStatus,
			current_usage_cents: null,
			usage_observed_at: null,
		});
		const { data } = await tools["organizations.spendingLimit.get"].execute(
			{ org_id: "org-1" },
		);
		expect(data.current_usage_cents).toBeNull();
		expect(data.usage_observed_at).toBeNull();
		expect(data.status).toBe("reached");
		expect(data.spending_limit_cents).toBe(10000);
		expect(data.spending_limit_enabled).toBe(true);
	});

	test.each([
		["new default-on", 10025, undefined],
		["new explicitly enforced", 10025, true],
		["enabling", 10000, true],
		["lowered enforced", 5000, undefined],
	] as const)("accepts a %s pending save without observed usage or a notification-only downgrade", async (_name, amount, enabled) => {
		const pendingStatus = {
			spending_limit_cents: amount,
			spending_limit_enabled: true,
			current_usage_cents: null,
			usage_observed_at: null,
			status: "pending",
			enforcement_status: "pending",
		};
		const { tools, requests } = setup(pendingStatus);
		const body = {
			spending_limit_cents: amount,
			...(enabled === undefined
				? {}
				: { spending_limit_enabled: enabled }),
		};
		const tool = tools["organizations.spendingLimit.set"];
		const { data } = await tool.execute({ org_id: "org-1", ...body });
		const { notice, ...saved } = data;
		expect(saved).toEqual(pendingStatus);
		expect(notice).toContain("Configuration accepted");
		expect(notice).toContain("retains the amount and suspension setting");
		expect(notice).toContain(
			"pending limit and enforcement status until evaluation",
		);
		expect(notice).toContain(
			"For enabled limits awaiting an evaluable current-invoice usage observation",
		);
		expect(requests.map((request) => request.method)).toEqual(["PUT"]);
		expect(await requests[0].json()).toEqual(body);
		expect(tool.requiresApproval).toBe(true);
	});

	test.each([
		{
			name: "a new notification-only limit",
			amount: 10000,
			enabled: false,
			usage: null,
			observed: null,
			status: "off",
			enforcement: "off",
		},
		{
			name: "a safe increase without recovery pending",
			amount: 20000,
			enabled: true,
			usage: fullStatus.current_usage_cents,
			observed: fullStatus.usage_observed_at,
			status: "active",
			enforcement: "off",
		},
		{
			name: "a safe increase with recovery pending",
			amount: 20000,
			enabled: true,
			usage: fullStatus.current_usage_cents,
			observed: fullStatus.usage_observed_at,
			status: "active",
			enforcement: "pending",
		},
	])("preserves $name and explains the pending-status exceptions", async ({
		amount,
		enabled,
		usage,
		observed,
		status,
		enforcement,
	}) => {
		const response = {
			spending_limit_cents: amount,
			spending_limit_enabled: enabled,
			current_usage_cents: usage,
			usage_observed_at: observed,
			status,
			enforcement_status: enforcement,
		};
		const { tools, requests } = setup(response);
		const body = {
			spending_limit_cents: amount,
			spending_limit_enabled: enabled,
		};
		const { data } = await tools["organizations.spendingLimit.set"].execute(
			{ org_id: "org-1", ...body },
		);
		const { notice, ...saved } = data;
		expect(saved).toEqual(response);
		expect(notice).toContain(
			"For enabled limits awaiting an evaluable current-invoice usage observation",
		);
		expect(notice).toContain(
			"New notification-only limits have limit status off",
		);
		expect(notice).toContain(
			"An existing unexpired block stays reached while usage is unavailable",
		);
		expect(notice).toContain(
			"Increases and disables need no fresh observation",
		);
		expect(notice).toContain(
			"safe increases can use the last observation to stay active or await recovery acknowledgement",
		);
		expect(requests.map((request) => request.method)).toEqual(["PUT"]);
		expect(await requests[0].json()).toEqual(body);
	});

	test.each([
		undefined,
		true,
		false,
	])("forwards explicit opt-in %s without defaulting the omitted boolean", async (enabled) => {
		const { tools, requests } = setup();
		const input = {
			org_id: "org-1",
			spending_limit_cents: 10000,
			...(enabled === undefined
				? {}
				: { spending_limit_enabled: enabled }),
		};
		const { data } =
			await tools["organizations.spendingLimit.set"].execute(input);
		expect(requests).toHaveLength(1);
		expect(requests[0].method).toBe("PUT");
		const { org_id: _, ...body } = input;
		expect(await requests[0].json()).toEqual(body);
		expect(data.warning).toBe(fullStatus.warning);
		expect(data.enforcement_status).toBe("pending");
		expect(data.notice).toContain("Configuration accepted");
	});

	test.each([
		0,
		-1,
		1.5,
		Number.MAX_SAFE_INTEGER + 1,
		Infinity,
		NaN,
		"100.00",
		null,
	])("refuses invalid cents %s before any API call", async (amount) => {
		const { tools, requests } = setup();
		await expect(
			Reflect.apply(
				tools["organizations.spendingLimit.set"].execute,
				undefined,
				[{ org_id: "org-1", spending_limit_cents: amount }],
			),
		).rejects.toThrow();
		expect(requests).toHaveLength(0);
	});

	test.each([
		1,
		Number.MAX_SAFE_INTEGER,
	])("round-trips exact boundary cents %s", async (amount) => {
		const { tools, requests } = setup({ spending_limit_cents: amount });
		const { data } = await tools["organizations.spendingLimit.set"].execute(
			{ org_id: "org-1", spending_limit_cents: amount },
		);
		expect(data.spending_limit_cents).toBe(amount);
		expect(await requests[0].json()).toEqual({
			spending_limit_cents: amount,
		});
	});

	test.each([
		"spending_limit_cents",
		"current_usage_cents",
		"generation",
	])("refuses an unsafe API %s rather than returning rounded data", async (field) => {
		const { tools } = setup({
			...fullStatus,
			[field]: Number.MAX_SAFE_INTEGER + 1,
		});
		await expect(
			tools["organizations.spendingLimit.get"].execute({
				org_id: "org-1",
			}),
		).rejects.toThrow();
	});

	test("disable sends one authenticated bodyless POST without requiring observed usage", async () => {
		const { tools, requests } = setup({ spending_limit_cents: 15325 });
		const tool = tools["organizations.spendingLimit.disable"];
		const { data } = await tool.execute({
			org_id: "org-1",
		});
		expect(requests.map((r) => r.method)).toEqual(["POST"]);
		expect(requests[0].url).toBe(
			"https://example.test/api/v2/organizations/org-1/billing/spending_limit/disable",
		);
		expect(requests[0].headers.get("authorization")).toBe(
			"Bearer test-key",
		);
		expect(await requests[0].text()).toBe("");
		expect(data.spending_limit_cents).toBe(15325);
		expect(tool.metadata).toMatchObject({
			method: "POST",
			path: "/organizations/{org_id}/billing/spending_limit/disable",
			readOnlySafe: false,
		});
	});

	test("disable leaves an unset amount unset without inventing status", async () => {
		const { tools, requests } = setup({ spending_limit_cents: null });
		const { data } = await tools[
			"organizations.spendingLimit.disable"
		].execute({ org_id: "org-1" });
		expect(requests.map((r) => r.method)).toEqual(["POST"]);
		expect(await requests[0].text()).toBe("");
		expect(data.spending_limit_cents).toBeNull();
		expect(data).not.toHaveProperty("spending_limit_enabled");
	});

	test.each([
		20000,
		null,
	])("disable preserves a concurrent threshold change to %s", async (amount) => {
		let current: {
			spending_limit_cents: number | null;
			spending_limit_enabled: boolean;
		} = {
			spending_limit_cents: 10000,
			spending_limit_enabled: true,
		};
		const requests: Request[] = [];
		const tools = createNeonTools({
			apiKey: "test-key",
			tools: ["organizations.spendingLimit.disable"],
			fetch: async (input, init) => {
				const request = new Request(input, init);
				requests.push(request);
				const snapshot = { ...current };
				if (requests.length === 1)
					current.spending_limit_cents = amount;
				if (request.method === "POST")
					current.spending_limit_enabled = false;
				if (request.method === "PUT")
					current = { ...current, ...(await request.json()) };
				return new Response(
					JSON.stringify(
						request.method === "GET" ? snapshot : current,
					),
					{
						headers: { "content-type": "application/json" },
					},
				);
			},
		});
		const { data } = await tools[
			"organizations.spendingLimit.disable"
		].execute({ org_id: "org-1" });
		expect(current).toEqual({
			spending_limit_cents: amount,
			spending_limit_enabled: false,
		});
		expect(data.spending_limit_cents).toBe(amount);
		expect(requests.map((r) => r.method)).toEqual(["POST"]);
		expect(await requests[0].text()).toBe("");
	});

	test.each([
		403, 404, 405, 501,
	])("disable surfaces permanent HTTP %s without fallback or retry", async (status) => {
		const { tools, requests } = setup(
			{
				code: "DISABLE_UNAVAILABLE",
				message: "Disable request rejected",
			},
			status,
		);
		await expect(
			tools["organizations.spendingLimit.disable"].execute({
				org_id: "org-1",
			}),
		).rejects.toMatchObject({ status });
		expect(requests.map((r) => r.method)).toEqual(["POST"]);
		expect(await requests[0].text()).toBe("");
	});

	test.each([
		423, 429, 503,
	])("disable retries transient HTTP %s with the same bodyless POST", async (status) => {
		vi.useFakeTimers();
		try {
			const requests: Request[] = [];
			const tools = createNeonTools({
				apiKey: "test-key",
				baseUrl: "https://example.test/api/v2",
				tools: ["organizations.spendingLimit.disable"],
				fetch: async (input, init) => {
					requests.push(new Request(input, init));
					return requests.length === 1
						? new Response(
								JSON.stringify({ message: "Try again" }),
								{
									status,
									headers: {
										"content-type": "application/json",
										"retry-after": "1",
									},
								},
							)
						: new Response(
								JSON.stringify({
									spending_limit_cents: 10000,
									spending_limit_enabled: false,
								}),
								{
									headers: {
										"content-type": "application/json",
									},
								},
							);
				},
			});
			const pending = tools[
				"organizations.spendingLimit.disable"
			].execute({ org_id: "org-1" });
			await vi.runAllTimersAsync();
			const { data } = await pending;
			expect(data.spending_limit_enabled).toBe(false);
			expect(requests.map((request) => request.method)).toEqual([
				"POST",
				"POST",
			]);
			for (const request of requests) {
				expect(request.url).toBe(
					"https://example.test/api/v2/organizations/org-1/billing/spending_limit/disable",
				);
				expect(request.headers.get("authorization")).toBe(
					"Bearer test-key",
				);
				expect(await request.text()).toBe("");
			}
		} finally {
			vi.useRealTimers();
		}
	});

	test("disable does not retry an ambiguous network failure", async () => {
		const requests: Request[] = [];
		const failure = new TypeError("Connection lost after sending request");
		const tools = createNeonTools({
			apiKey: "test-key",
			tools: ["organizations.spendingLimit.disable"],
			fetch: async (input, init) => {
				requests.push(new Request(input, init));
				throw failure;
			},
		});
		await expect(
			tools["organizations.spendingLimit.disable"].execute({
				org_id: "org-1",
			}),
		).rejects.toMatchObject({ kind: "network" });
		expect(requests.map((request) => request.method)).toEqual(["POST"]);
		expect(await requests[0].text()).toBe("");
	});

	test.each([
		"organizations.spendingLimit.set",
		"organizations.spendingLimit.disable",
	] as const)("%s refuses read-only execution before network access", async (selector) => {
		const { tools, requests } = setup();
		await expect(
			tools[selector].execute(
				{ org_id: "org-1", spending_limit_cents: 10000 },
				{ readOnly: true },
			),
		).rejects.toThrow("read-only");
		expect(requests).toHaveLength(0);
		expect(tools[selector].requiresApproval).toBe(true);
		expect(tools[selector].annotations).toMatchObject({
			readOnlyHint: false,
			destructiveHint: true,
			idempotentHint: true,
		});
	});

	test.each([
		"SPENDING_LIMIT_EXCEEDED",
		"INSUFFICIENT_ORG_PERMISSIONS",
	])("preserves 403 %s without retrying", async (code) => {
		const { tools, requests } = setup(
			{ code, message: "Denied by policy" },
			403,
		);
		await expect(
			tools["organizations.spendingLimit.disable"].execute({
				org_id: "org-1",
			}),
		).rejects.toMatchObject({ code, status: 403, name: "NeonAuthError" });
		expect(requests).toHaveLength(1);
		await expect(
			tools["organizations.spendingLimit.set"].execute({
				org_id: "org-1",
				spending_limit_cents: 10000,
			}),
		).rejects.toBeInstanceOf(NeonAuthError);
		expect(requests).toHaveLength(2);
	});
});
