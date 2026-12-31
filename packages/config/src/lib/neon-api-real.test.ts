import { createServer } from "node:http";
import { describe, expect, test, vi } from "vitest";
import { ErrorCode, PlatformError } from "./errors.js";
import {
	buildFunctionDeployForm,
	collectCursorPages,
	createNeonAuthRestInput,
	createRealNeonApi,
	customDomainsUnavailableError,
	isPreviewFeatureUnavailable,
	previewUnavailableError,
	readJsonBody,
	retryOnLocked,
} from "./neon-api-real.js";

const FAST_CONFIG = { maxAttempts: 5, initialDelayMs: 1, maxDelayMs: 4 };

describe("Realtime adapter", () => {
	test("maps the generated GET/POST/DELETE operations", async () => {
		const requests: Array<{
			method: string;
			url: string;
			body: unknown;
		}> = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const request =
					input instanceof Request ? input : new Request(input, init);
				const text = await request.clone().text();
				requests.push({
					method: request.method,
					url: request.url,
					body: text === "" ? undefined : JSON.parse(text),
				});
				if (request.method === "GET") {
					if (request.url.endsWith("/realtime/secret")) {
						return new Response(
							JSON.stringify({
								secret: "nrt_live_1_test-secret",
								pending: false,
							}),
							{
								status: 200,
								headers: {
									"Content-Type": "application/json",
								},
							},
						);
					}
					return new Response(
						JSON.stringify({
							enabled: true,
							pending: false,
							invocation_url:
								"https://br-main.realtime.example.com",
							revision: 3,
							allowed_origins: ["https://app.example.com"],
						}),
						{
							status: 200,
							headers: { "Content-Type": "application/json" },
						},
					);
				}
				return new Response(null, { status: 202 });
			}),
		);
		try {
			const api = createRealNeonApi({
				apiKey: "test-key",
				baseUrl: "https://api.example.test/api/v2",
			});
			await expect(
				api.getProjectBranchRealtime?.("proj-one", "br-main"),
			).resolves.toEqual({
				enabled: true,
				pending: false,
				invocationUrl: "https://br-main.realtime.example.com",
				revision: 3,
				allowedOrigins: ["https://app.example.com"],
			});
			await expect(
				api.getProjectBranchRealtimeSecret?.("proj-one", "br-main"),
			).resolves.toEqual({
				secret: "nrt_live_1_test-secret",
				pending: false,
			});
			await api.enableProjectBranchRealtime?.("proj-one", "br-main", {
				allowedOrigins: ["https://app.example.com"],
			});
			await api.disableProjectBranchRealtime?.("proj-one", "br-main");

			expect(requests).toEqual([
				{
					method: "GET",
					url: "https://api.example.test/api/v2/projects/proj-one/branches/br-main/realtime",
					body: undefined,
				},
				{
					method: "GET",
					url: "https://api.example.test/api/v2/projects/proj-one/branches/br-main/realtime/secret",
					body: undefined,
				},
				{
					method: "POST",
					url: "https://api.example.test/api/v2/projects/proj-one/branches/br-main/realtime",
					body: {
						allowed_origins: ["https://app.example.com"],
					},
				},
				{
					method: "DELETE",
					url: "https://api.example.test/api/v2/projects/proj-one/branches/br-main/realtime",
					body: undefined,
				},
			]);
		} finally {
			vi.unstubAllGlobals();
		}
	});
});

describe("retryOnLocked", () => {
	test("returns the value when the call succeeds on the first try", async () => {
		let calls = 0;
		const result = await retryOnLocked(async () => {
			calls += 1;
			return "ok";
		}, FAST_CONFIG);
		expect(result).toBe("ok");
		expect(calls).toBe(1);
	});

	test("retries on HTTP 423 and eventually succeeds", async () => {
		let calls = 0;
		const result = await retryOnLocked(async () => {
			calls += 1;
			if (calls < 3) {
				throw Object.assign(new Error("locked"), {
					response: { status: 423 },
				});
			}
			return "after-retries";
		}, FAST_CONFIG);
		expect(result).toBe("after-retries");
		expect(calls).toBe(3);
	});

	test("does not retry on non-423 errors", async () => {
		let calls = 0;
		await expect(
			retryOnLocked(async () => {
				calls += 1;
				throw Object.assign(new Error("bad request"), {
					response: { status: 400 },
				});
			}, FAST_CONFIG),
		).rejects.toMatchObject({ message: "bad request" });
		expect(calls).toBe(1);
	});

	test("rethrows the last 423 after maxAttempts", async () => {
		let calls = 0;
		await expect(
			retryOnLocked(async () => {
				calls += 1;
				throw Object.assign(new Error("still locked"), {
					response: { status: 423 },
				});
			}, FAST_CONFIG),
		).rejects.toMatchObject({ message: "still locked" });
		expect(calls).toBe(FAST_CONFIG.maxAttempts);
	});
});

describe("buildFunctionDeployForm", () => {
	const bundle = new Uint8Array([0x50, 0x4b, 0x03, 0x04]); // "PK\x03\x04"

	test("matches the FunctionDeployRequest spec fields (zip / runtime / environment)", () => {
		const form = buildFunctionDeployForm({
			bundle,
			runtime: "nodejs24",
			environment: { RESEND_API_KEY: "re_abc", STRIPE: "sk_x" },
		});
		// Exactly the three spec fields — no legacy `file` / `concurrency`.
		expect([...form.keys()].sort()).toEqual([
			"environment",
			"runtime",
			"zip",
		]);
		expect(form.has("file")).toBe(false);
		expect(form.has("concurrency")).toBe(false);
		expect(form.get("runtime")).toBe("nodejs24");
		const zip = form.get("zip");
		expect(zip).toBeInstanceOf(Blob);
		expect((zip as Blob).type).toBe("application/zip");
	});

	test("encodes environment as a single JSON-encoded string map", () => {
		const form = buildFunctionDeployForm({
			bundle,
			runtime: "nodejs24",
			environment: { A: "1", B: "two" },
		});
		// Spec: `environment` is one JSON string, NOT bracketed `environment[A]` parts.
		expect(form.has("environment[A]")).toBe(false);
		expect(JSON.parse(form.get("environment") as string)).toEqual({
			A: "1",
			B: "two",
		});
	});

	test("omits the environment field entirely when there are no vars", () => {
		const form = buildFunctionDeployForm({
			bundle,
			runtime: "nodejs24",
			environment: {},
		});
		expect(form.has("environment")).toBe(false);
		expect([...form.keys()].sort()).toEqual(["runtime", "zip"]);
	});

	test("encodes config variables as their own JSON part next to environment", () => {
		const form = buildFunctionDeployForm({
			bundle,
			runtime: "nodejs24",
			environment: { TOKEN: "t" },
			config: { LOG_LEVEL: "info", REGION: "" },
		});
		expect(JSON.parse(form.get("environment") as string)).toEqual({
			TOKEN: "t",
		});
		expect(JSON.parse(form.get("config") as string)).toEqual({
			LOG_LEVEL: "info",
			REGION: "",
		});
	});

	test("omits the config field when there are no config variables", () => {
		for (const config of [undefined, {}]) {
			const form = buildFunctionDeployForm({
				bundle,
				runtime: "nodejs24",
				environment: {},
				...(config ? { config } : {}),
			});
			expect(form.has("config")).toBe(false);
		}
	});
});

describe("createNeonAuthRestInput", () => {
	test("uses the documented Better Auth provider value", () => {
		expect(createNeonAuthRestInput({})).toEqual({
			auth_provider: "better_auth",
		});
	});

	test("includes the database name when one is selected", () => {
		expect(createNeonAuthRestInput({ databaseName: "app" })).toEqual({
			auth_provider: "better_auth",
			database_name: "app",
		});
	});
});

describe("readJsonBody", () => {
	test("parses a JSON body", async () => {
		await expect(
			readJsonBody(new Response('{"message":"hi"}')),
		).resolves.toEqual({ message: "hi" });
	});

	test("returns {} for an empty body", async () => {
		await expect(readJsonBody(new Response(""))).resolves.toEqual({});
	});

	test("wraps a non-JSON body as { message } instead of throwing", async () => {
		// A real Neon 404 for a Preview route returns this plain-text body.
		await expect(
			readJsonBody(new Response("this route does not exist")),
		).resolves.toEqual({ message: "this route does not exist" });
	});
});

describe("isPreviewFeatureUnavailable", () => {
	const platformError = (
		code: string,
		details: Record<string, unknown>,
	): PlatformError => new PlatformError(code, "boom", { details });

	test("true for a 404 'this route does not exist' (route not deployed)", () => {
		expect(
			isPreviewFeatureUnavailable(
				platformError(ErrorCode.NotFound, {
					status: 404,
					neonMessage: "this route does not exist",
				}),
			),
		).toBe(true);
	});

	test("false for a plain 404 without an unavailability message (feature exists, not enabled)", () => {
		expect(
			isPreviewFeatureUnavailable(
				platformError(ErrorCode.NotFound, { status: 404 }),
			),
		).toBe(false);
	});

	test("true for a 503 'not available for this project'", () => {
		expect(
			isPreviewFeatureUnavailable(
				platformError(ErrorCode.ServerError, {
					status: 503,
					neonMessage:
						"platform functions not available for this project",
				}),
			),
		).toBe(true);
	});

	test("false for a 503 without an unavailability message (real transient error)", () => {
		expect(
			isPreviewFeatureUnavailable(
				platformError(ErrorCode.ServerError, {
					status: 503,
					neonMessage: "internal error",
				}),
			),
		).toBe(false);
	});

	test("false for unrelated errors", () => {
		expect(isPreviewFeatureUnavailable(new Error("nope"))).toBe(false);
		expect(
			isPreviewFeatureUnavailable(
				platformError(ErrorCode.Unauthorized, { status: 401 }),
			),
		).toBe(false);
	});
});

describe("previewUnavailableError", () => {
	test("503 with region-unavailable API body: points at supported regions", () => {
		const original = new PlatformError(ErrorCode.ServerError, "boom", {
			details: {
				status: 503,
				neonMessage:
					'platform service not available for this region; cell_id:"aws-us-west-2-cell-9"',
				requestId: "req-503-region",
			},
		});
		const wrapped = previewUnavailableError(
			original,
			"Object storage (buckets)",
		);
		expect(wrapped).toBeInstanceOf(PlatformError);
		if (!(wrapped instanceof PlatformError)) throw new Error("not wrapped");
		expect(wrapped.code).toBe(ErrorCode.FeatureUnavailable);
		expect(wrapped.message).toMatch(
			/Object storage \(buckets\) isn't available for this Neon project/,
		);
		expect(wrapped.message).toMatch(/HTTP 503 Service Unavailable/);
		expect(wrapped.message).toMatch(
			/platform service not available for this region/,
		);
		expect(wrapped.message).toMatch(/request id req-503-region/);
		expect(wrapped.message).toMatch(/currently only available in/);
		expect(wrapped.message).toMatch(/more regions are coming shortly/);
		expect(wrapped.message).toMatch(/aws-us-east-2/);
		expect(wrapped.message).toMatch(/aws-us-east-1/);
		expect(wrapped.message).toMatch(/aws-eu-central-1/);
		expect(wrapped.message).toMatch(/aws-ap-southeast-1/);
		expect(wrapped.message).toMatch(/one of those regions/);
		expect(wrapped.message).not.toMatch(/private preview/);
		expect(wrapped.message).not.toMatch(/neonstatus\.com/);
		expect(wrapped.details.status).toBe(503);
		expect(wrapped.details.neonMessage).toBe(
			'platform service not available for this region; cell_id:"aws-us-west-2-cell-9"',
		);
		expect(wrapped.details.requestId).toBe("req-503-region");
	});

	test("503 with project-unavailable API body: points at supported regions", () => {
		const original = new PlatformError(ErrorCode.ServerError, "boom", {
			details: {
				status: 503,
				neonMessage:
					"platform functions not available for this project",
				requestId: "req-503",
			},
		});
		const wrapped = previewUnavailableError(original, "Functions");
		expect(wrapped).toBeInstanceOf(PlatformError);
		if (!(wrapped instanceof PlatformError)) throw new Error("not wrapped");
		expect(wrapped.code).toBe(ErrorCode.FeatureUnavailable);
		expect(wrapped.message).toMatch(
			/Functions isn't available for this Neon project/,
		);
		expect(wrapped.message).toMatch(/HTTP 503 Service Unavailable/);
		expect(wrapped.message).toMatch(
			/platform functions not available for this project/,
		);
		expect(wrapped.message).toMatch(/request id req-503/);
		expect(wrapped.message).toMatch(/currently only available in/);
		expect(wrapped.message).toMatch(/more regions are coming shortly/);
		expect(wrapped.message).toMatch(/aws-us-east-2/);
		expect(wrapped.message).toMatch(/aws-us-east-1/);
		expect(wrapped.message).toMatch(/aws-eu-central-1/);
		expect(wrapped.message).toMatch(/aws-ap-southeast-1/);
		expect(wrapped.message).toMatch(/one of those regions/);
		expect(wrapped.message).not.toMatch(/neonstatus\.com/);
		expect(wrapped.details.status).toBe(503);
		expect(wrapped.details.requestId).toBe("req-503");
	});

	test("503 without region signal: incident guidance", () => {
		const original = new PlatformError(ErrorCode.ServerError, "boom", {
			details: {
				status: 503,
				neonMessage: "service not available",
				requestId: "req-503-transient",
			},
		});
		const wrapped = previewUnavailableError(original, "Functions");
		if (!(wrapped instanceof PlatformError)) throw new Error("not wrapped");
		expect(wrapped.message).toMatch(/incident/);
		expect(wrapped.message).toMatch(/neonstatus\.com/);
		expect(wrapped.message).not.toMatch(/aws-us-east-2/);
		expect(wrapped.message).not.toMatch(/aws-us-east-1/);
		expect(wrapped.message).not.toMatch(/aws-eu-central-1/);
		expect(wrapped.message).not.toMatch(/aws-ap-southeast-1/);
	});

	test("404: points at supported regions", () => {
		const original = new PlatformError(ErrorCode.NotFound, "boom", {
			details: { status: 404, neonMessage: "this route does not exist" },
		});
		const wrapped = previewUnavailableError(
			original,
			"Object storage (buckets)",
		);
		if (!(wrapped instanceof PlatformError)) throw new Error("not wrapped");
		expect(wrapped.code).toBe(ErrorCode.FeatureUnavailable);
		expect(wrapped.message).toMatch(/HTTP 404 Not Found/);
		expect(wrapped.message).toMatch(/currently only available in/);
		expect(wrapped.message).toMatch(/more regions are coming shortly/);
		expect(wrapped.message).toMatch(/aws-us-east-2/);
		expect(wrapped.message).toMatch(/aws-us-east-1/);
		expect(wrapped.message).toMatch(/aws-eu-central-1/);
		expect(wrapped.message).toMatch(/aws-ap-southeast-1/);
		expect(wrapped.message).toMatch(/one of those regions/);
		expect(wrapped.message).toMatch(/your neon\.ts/);
		expect(wrapped.message).toMatch(/AI Gateway/);
		expect(wrapped.message).not.toMatch(/preview. block/);
		expect(wrapped.message).not.toMatch(/private preview/);
		expect(wrapped.message).not.toMatch(/neonstatus\.com/);
		expect(wrapped.details.status).toBe(404);
	});

	test("passes a non-unavailable error through unchanged", () => {
		const original = new PlatformError(ErrorCode.Unauthorized, "nope", {
			details: { status: 401 },
		});
		expect(previewUnavailableError(original, "Functions")).toBe(original);
	});
});

describe("customDomainsUnavailableError", () => {
	test("404 does not prescribe a Functions region", () => {
		const original = new PlatformError(ErrorCode.NotFound, "boom", {
			details: {
				status: 404,
				neonMessage: "custom domains not available for this project",
				requestId: "req-cdom",
			},
		});
		const wrapped = customDomainsUnavailableError(original);
		expect(wrapped).toBeInstanceOf(PlatformError);
		if (!(wrapped instanceof PlatformError)) throw new Error("not wrapped");
		expect(wrapped.code).toBe(ErrorCode.FeatureUnavailable);
		expect(wrapped.message).toMatch(
			/Custom domains aren't available for this Neon project/,
		);
		expect(wrapped.message).toMatch(/HTTP 404 Not Found/);
		expect(wrapped.message).toMatch(
			/custom domains not available for this project/,
		);
		expect(wrapped.message).toMatch(/request id req-cdom/);
		expect(wrapped.message).toMatch(/enabled per project/);
		expect(wrapped.message).toMatch(/Remove `customDomains`/);
		expect(wrapped.message).not.toMatch(/aws-us-east-2/);
		expect(wrapped.message).not.toMatch(/aws-us-east-1/);
		expect(wrapped.message).not.toMatch(/aws-eu-central-1/);
		expect(wrapped.message).not.toMatch(/aws-ap-southeast-1/);
		expect(wrapped.message).not.toMatch(/neon link/);
		expect(wrapped.message).not.toMatch(/one of those regions/);
	});

	test("503 with project-unavailable body still does not prescribe a region", () => {
		const original = new PlatformError(ErrorCode.ServerError, "boom", {
			details: {
				status: 503,
				neonMessage: "custom domains not available for this project",
			},
		});
		const wrapped = customDomainsUnavailableError(original);
		if (!(wrapped instanceof PlatformError)) throw new Error("not wrapped");
		expect(wrapped.message).toMatch(/Remove `customDomains`/);
		expect(wrapped.message).not.toMatch(/aws-us-east-2/);
		expect(wrapped.message).not.toMatch(/aws-us-east-1/);
		expect(wrapped.message).not.toMatch(/aws-eu-central-1/);
		expect(wrapped.message).not.toMatch(/aws-ap-southeast-1/);
		expect(wrapped.message).not.toMatch(/neon link/);
	});

	test("503 without unavailability signal: incident guidance", () => {
		const original = new PlatformError(ErrorCode.ServerError, "boom", {
			details: {
				status: 503,
				neonMessage: "service not available",
			},
		});
		const wrapped = customDomainsUnavailableError(original);
		if (!(wrapped instanceof PlatformError)) throw new Error("not wrapped");
		expect(wrapped.message).toMatch(/incident/);
		expect(wrapped.message).toMatch(/neonstatus\.com/);
		expect(wrapped.message).not.toMatch(/aws-us-east-2/);
		expect(wrapped.message).not.toMatch(/aws-us-east-1/);
		expect(wrapped.message).not.toMatch(/aws-eu-central-1/);
		expect(wrapped.message).not.toMatch(/aws-ap-southeast-1/);
		expect(wrapped.message).not.toMatch(/Remove `customDomains`/);
	});

	test("passes a non-unavailable error through unchanged", () => {
		const original = new PlatformError(ErrorCode.Unauthorized, "nope", {
			details: { status: 401 },
		});
		expect(customDomainsUnavailableError(original)).toBe(original);
	});
});

describe("collectCursorPages", () => {
	test("walks every page and stops when next repeats", async () => {
		const pages = [
			{ items: ["a"], next: "p2" },
			{ items: ["b"], next: "p2" },
		];
		let calls = 0;
		const items = await collectCursorPages(async () => {
			const page = pages[calls];
			if (page === undefined) throw new Error("over-fetched");
			calls += 1;
			return page;
		});
		expect(items).toEqual(["a", "b"]);
		expect(calls).toBe(2);
	});

	test("passes the previous next cursor into the following fetch", async () => {
		const seen: Array<string | undefined> = [];
		const items = await collectCursorPages(async (cursor) => {
			seen.push(cursor);
			if (cursor === undefined) return { items: [1], next: "two" };
			return { items: [2] };
		});
		expect(seen).toEqual([undefined, "two"]);
		expect(items).toEqual([1, 2]);
	});
});

describe("getNeonDataApi", () => {
	const DATA_API_PATH = "/projects/proj-1/branches/br-1/data-api/neondb";

	const withDataApiServer = async (
		body: Record<string, unknown>,
		run: (api: ReturnType<typeof createRealNeonApi>) => Promise<void>,
	) => {
		const server = createServer((req, res) => {
			const path = new URL(req.url ?? "/", "http://localhost").pathname;
			req.resume();
			req.on("end", () => {
				res.setHeader("content-type", "application/json");
				res.statusCode = path === DATA_API_PATH ? 200 : 500;
				res.end(JSON.stringify(body));
			});
		});
		try {
			await new Promise<void>((resolve) => server.listen(0, resolve));
			const address = server.address();
			if (address === null || typeof address === "string") {
				throw new Error("test server has no port");
			}
			await run(
				createRealNeonApi({
					apiKey: "test-key",
					baseUrl: `http://localhost:${address.port}`,
				}),
			);
		} finally {
			server.closeAllConnections();
			await new Promise((resolve) => server.close(resolve));
		}
	};

	test("carries the auth provider and external wiring when the API reports them", async () => {
		await withDataApiServer(
			{
				url: "https://data.example/neondb",
				status: "active",
				auth_provider: "external",
				jwks_url: "https://idp.example/.well-known/jwks.json",
				provider_name: "Clerk",
				jwt_audience: "my-api",
			},
			async (api) => {
				const snapshot = await api.getNeonDataApi(
					"proj-1",
					"br-1",
					"neondb",
				);
				expect(snapshot).toEqual({
					url: "https://data.example/neondb",
					status: "active",
					authProvider: "external",
					jwksUrl: "https://idp.example/.well-known/jwks.json",
					providerName: "Clerk",
					jwtAudience: "my-api",
				});
			},
		);
	});

	test("leaves the provider absent for a response that predates it, and ignores unknown values", async () => {
		await withDataApiServer(
			{ url: "https://data.example/neondb", status: "active" },
			async (api) => {
				const snapshot = await api.getNeonDataApi(
					"proj-1",
					"br-1",
					"neondb",
				);
				expect(snapshot).toEqual({
					url: "https://data.example/neondb",
					status: "active",
				});
			},
		);
		await withDataApiServer(
			{
				url: "https://data.example/neondb",
				status: "active",
				auth_provider: "something-new",
			},
			async (api) => {
				const snapshot = await api.getNeonDataApi(
					"proj-1",
					"br-1",
					"neondb",
				);
				expect(snapshot?.authProvider).toBeUndefined();
			},
		);
	});
});

describe("getConnectionUri", () => {
	test("names the branch, not the database or role, when the lookup fails", async () => {
		const server = createServer((req, res) => {
			req.resume();
			req.on("end", () => {
				res.statusCode = 404;
				res.setHeader("content-type", "application/json");
				res.end(JSON.stringify({ message: "not found" }));
			});
		});
		try {
			await new Promise<void>((resolve) => server.listen(0, resolve));
			const address = server.address();
			if (address === null || typeof address === "string") {
				throw new Error("test server has no port");
			}
			const api = createRealNeonApi({
				apiKey: "test-key",
				baseUrl: `http://localhost:${address.port}`,
			});
			const failure = api.getConnectionUri("proj-1", {
				branchId: "br-1",
				databaseName: "app_db",
				roleName: "app_owner",
				pooled: false,
			});
			await expect(failure).rejects.toThrow(
				/^getConnectionUri\(proj-1\/br-1\) failed: /,
			);
			await expect(failure).rejects.not.toThrow(/app_db|app_owner/);
		} finally {
			server.closeAllConnections();
			await new Promise((resolve) => server.close(resolve));
		}
	});
});

describe("enableNeonAuth", () => {
	const AUTH_PATH = "/projects/proj-1/branches/br-1/auth";
	const API_MESSAGE =
		"The `neon_auth` schema already exists and cannot be automatically provisioned. Please drop the existing `neon_auth` schema before provisioning Neon Auth.";

	const withAuthServer = async (
		get: { status: number; body: unknown },
		run: (
			api: ReturnType<typeof createRealNeonApi>,
			requests: string[],
		) => Promise<void>,
	) => {
		const requests: string[] = [];
		const server = createServer((req, res) => {
			const path = new URL(req.url ?? "/", "http://localhost").pathname;
			requests.push(`${req.method} ${path}`);
			req.resume();
			req.on("end", () => {
				res.setHeader("content-type", "application/json");
				if (path === AUTH_PATH && req.method === "POST") {
					res.statusCode = 409;
					res.end(
						JSON.stringify({
							request_id: "req-1",
							code: "",
							message: API_MESSAGE,
						}),
					);
				} else if (path === AUTH_PATH && req.method === "GET") {
					res.statusCode = get.status;
					res.end(JSON.stringify(get.body));
				} else {
					res.statusCode = 500;
					res.end(
						JSON.stringify({
							message: `unexpected ${req.method} ${path}`,
						}),
					);
				}
			});
		});
		try {
			await new Promise<void>((resolve) => server.listen(0, resolve));
			const address = server.address();
			if (address === null || typeof address === "string") {
				throw new Error("test server has no port");
			}
			await run(
				createRealNeonApi({
					apiKey: "test-key",
					baseUrl: `http://localhost:${address.port}`,
				}),
				requests,
			);
		} finally {
			server.closeAllConnections();
			await new Promise((resolve) => server.close(resolve));
		}
	};

	test("returns the existing integration when the branch already has Neon Auth", async () => {
		await withAuthServer(
			{
				status: 200,
				body: {
					auth_provider: "better_auth",
					auth_provider_project_id: "auth-1",
					jwks_url: "https://auth.example/jwks",
					base_url: "https://auth.example",
				},
			},
			async (api, requests) => {
				await expect(
					api.enableNeonAuth("proj-1", "br-1"),
				).resolves.toEqual({
					projectId: "auth-1",
					jwksUrl: "https://auth.example/jwks",
					baseUrl: "https://auth.example",
					authProvider: "better_auth",
				});
				expect(requests).toEqual([
					`POST ${AUTH_PATH}`,
					`GET ${AUTH_PATH}`,
				]);
			},
		);
	});

	test("reports the API's reason, not a name collision, when a branch without Neon Auth cannot be provisioned", async () => {
		await withAuthServer(
			{
				status: 404,
				body: { message: "Neon Auth is not enabled for this branch" },
			},
			async (api, requests) => {
				const failure = api.enableNeonAuth("proj-1", "br-1");
				await expect(failure).rejects.toMatchObject({
					code: ErrorCode.Conflict,
				});
				await expect(failure).rejects.toThrow(
					`enableNeonAuth(proj-1/br-1) failed: Neon API said: "${API_MESSAGE}" (request id req-1).`,
				);
				await expect(failure).rejects.not.toThrow("name collision");
				expect(requests).toEqual([
					`POST ${AUTH_PATH}`,
					`GET ${AUTH_PATH}`,
				]);
			},
		);
	});
});

describe("updateBranchFunction", () => {
	test("PATCHes the display name and returns the updated function", async () => {
		const requests: { method?: string; path: string; body: unknown }[] = [];
		const server = createServer((req, res) => {
			let text = "";
			req.on("data", (chunk) => {
				text += chunk;
			});
			req.on("end", () => {
				requests.push({
					method: req.method,
					path: req.url ?? "",
					body: JSON.parse(text),
				});
				res.setHeader("content-type", "application/json");
				res.end(
					JSON.stringify({
						function: {
							id: "fn-1",
							slug: "sum",
							name: "sum of two numbers",
							invocation_url: "https://br-main-sum.example.test/",
							created_at: "2026-11-17T00:00:00Z",
						},
					}),
				);
			});
		});
		try {
			await new Promise<void>((resolve) => server.listen(0, resolve));
			const address = server.address();
			if (address === null || typeof address === "string") {
				throw new Error("test server has no port");
			}
			const api = createRealNeonApi({
				apiKey: "test-key",
				baseUrl: `http://localhost:${address.port}`,
			});

			await expect(
				api.updateBranchFunction?.("proj-one", "br-main", "sum", {
					name: "sum of two numbers",
				}),
			).resolves.toEqual({
				id: "fn-1",
				slug: "sum",
				name: "sum of two numbers",
				invocationUrl: "https://br-main-sum.example.test/",
			});
			expect(requests).toEqual([
				{
					method: "PATCH",
					path: "/projects/proj-one/branches/br-main/functions/sum",
					body: { name: "sum of two numbers" },
				},
			]);
		} finally {
			server.closeAllConnections();
			await new Promise((resolve) => server.close(resolve));
		}
	});
});

describe("createBranch", () => {
	const makeOperation = (
		id: string,
		action: string,
		status: string,
		error?: string,
	) => ({
		id,
		project_id: "proj-one",
		branch_id: "br-child",
		action,
		status,
		failures_count: 0,
		total_duration_ms: 0,
		created_at: "2026-12-10T00:00:00Z",
		updated_at: "2026-12-10T00:00:00Z",
		...(error ? { error } : {}),
	});

	const makeBranchResponse = (operations?: unknown[]) => ({
		branch: {
			id: "br-child",
			project_id: "proj-one",
			name: "dev",
			current_state: "ready",
			default: false,
			protected: false,
			created_at: "2026-12-10T00:00:00Z",
			updated_at: "2026-12-10T00:00:00Z",
		},
		endpoints: [],
		...(operations ? { operations } : {}),
	});

	test("waits for create_branch operations to finish and skips other actions", async () => {
		const requests: string[] = [];
		let polls = 0;
		const server = createServer((req, res) => {
			requests.push(`${req.method} ${req.url}`);
			res.setHeader("content-type", "application/json");
			if (
				req.method === "POST" &&
				req.url === "/projects/proj-one/branches"
			) {
				res.end(
					JSON.stringify(
						makeBranchResponse([
							makeOperation(
								"op-create",
								"create_branch",
								"running",
							),
							makeOperation(
								"op-compute",
								"start_compute",
								"scheduling",
							),
						]),
					),
				);
				return;
			}
			if (
				req.method === "GET" &&
				req.url === "/projects/proj-one/operations/op-create"
			) {
				polls += 1;
				res.end(
					JSON.stringify({
						operation: makeOperation(
							"op-create",
							"create_branch",
							polls >= 2 ? "finished" : "running",
						),
					}),
				);
				return;
			}
			res.statusCode = 404;
			res.end("{}");
		});
		try {
			await new Promise<void>((resolve) => server.listen(0, resolve));
			const address = server.address();
			if (address === null || typeof address === "string") {
				throw new Error("test server has no port");
			}
			const api = createRealNeonApi({
				apiKey: "test-key",
				baseUrl: `http://localhost:${address.port}`,
			});

			const created = await api.createBranch("proj-one", {
				name: "dev",
				parentId: "br-main",
			});

			expect(created.branch.id).toBe("br-child");
			expect(requests).toEqual([
				"POST /projects/proj-one/branches",
				"GET /projects/proj-one/operations/op-create",
				"GET /projects/proj-one/operations/op-create",
			]);
		} finally {
			server.closeAllConnections();
			await new Promise((resolve) => server.close(resolve));
		}
	});

	test("throws when the create_branch operation fails", async () => {
		const server = createServer((req, res) => {
			res.setHeader("content-type", "application/json");
			if (
				req.method === "POST" &&
				req.url === "/projects/proj-one/branches"
			) {
				res.end(
					JSON.stringify(
						makeBranchResponse([
							makeOperation(
								"op-create",
								"create_branch",
								"running",
							),
						]),
					),
				);
				return;
			}
			if (
				req.method === "GET" &&
				req.url === "/projects/proj-one/operations/op-create"
			) {
				res.end(
					JSON.stringify({
						operation: makeOperation(
							"op-create",
							"create_branch",
							"failed",
							"storage clone failed",
						),
					}),
				);
				return;
			}
			res.statusCode = 404;
			res.end("{}");
		});
		try {
			await new Promise<void>((resolve) => server.listen(0, resolve));
			const address = server.address();
			if (address === null || typeof address === "string") {
				throw new Error("test server has no port");
			}
			const api = createRealNeonApi({
				apiKey: "test-key",
				baseUrl: `http://localhost:${address.port}`,
			});

			await expect(
				api.createBranch("proj-one", {
					name: "dev",
					parentId: "br-main",
				}),
			).rejects.toThrow(/op-create.*failed.*storage clone failed/);
		} finally {
			server.closeAllConnections();
			await new Promise((resolve) => server.close(resolve));
		}
	});

	test("returns without polling when operations are absent", async () => {
		const requests: string[] = [];
		const server = createServer((req, res) => {
			requests.push(`${req.method} ${req.url}`);
			res.setHeader("content-type", "application/json");
			res.end(JSON.stringify(makeBranchResponse()));
		});
		try {
			await new Promise<void>((resolve) => server.listen(0, resolve));
			const address = server.address();
			if (address === null || typeof address === "string") {
				throw new Error("test server has no port");
			}
			const api = createRealNeonApi({
				apiKey: "test-key",
				baseUrl: `http://localhost:${address.port}`,
			});

			const created = await api.createBranch("proj-one", { name: "dev" });
			expect(created.branch.id).toBe("br-child");
			expect(requests).toEqual(["POST /projects/proj-one/branches"]);
		} finally {
			server.closeAllConnections();
			await new Promise((resolve) => server.close(resolve));
		}
	});
});

describe("function runtime", () => {
	test("reads the runtime of the active deployment, else the newest one", async () => {
		const deployment = (id: number, runtime: string) => ({
			id,
			status: "completed",
			memory_mib: 2048,
			runtime,
			created_at: "2026-11-26T00:00:00Z",
		});
		vi.stubGlobal(
			"fetch",
			vi.fn(
				async () =>
					new Response(
						JSON.stringify({
							functions: [
								{
									id: "fn-1",
									slug: "web",
									name: "web",
									invocation_url: "https://web.example.test/",
									created_at: "2026-11-26T00:00:00Z",
									active_deployment: deployment(
										3,
										"nodejs24",
									),
									current_deployment: deployment(
										4,
										"nodejs24",
									),
								},
								{
									id: "fn-2",
									slug: "api",
									name: "api",
									invocation_url: "https://api.example.test/",
									created_at: "2026-11-26T00:00:00Z",
									current_deployment: {
										...deployment(1, "python314"),
										status: "building",
									},
								},
								{
									id: "fn-3",
									slug: "empty",
									name: "empty",
									invocation_url:
										"https://empty.example.test/",
									created_at: "2026-11-26T00:00:00Z",
								},
							],
						}),
						{
							status: 200,
							headers: { "Content-Type": "application/json" },
						},
					),
			),
		);
		try {
			const api = createRealNeonApi({
				apiKey: "test-key",
				baseUrl: "https://api.example.test/api/v2",
			});
			const functions = await api.listBranchFunctions(
				"proj-one",
				"br-main",
			);
			expect(
				functions.map(({ slug, runtime }) => ({ slug, runtime })),
			).toEqual([
				{ slug: "web", runtime: "nodejs24" },
				{ slug: "api", runtime: "python314" },
				{ slug: "empty", runtime: undefined },
			]);
			expect(functions[2]).not.toHaveProperty("runtime");
		} finally {
			vi.unstubAllGlobals();
		}
	});
});
