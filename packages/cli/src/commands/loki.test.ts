import { execFile } from "node:child_process";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import YAML from "yaml";
import { getErrorAnalyticsEventProperties } from "../analytics.js";
import { getApiClient, NeonApiError } from "../api.js";
import { handler } from "./loki.js";

const EXPRESSION = '{service_name="neon-function/api"} |= "error & a+b=1"';
const ENVELOPE = {
	status: "success",
	warnings: [
		"results truncated: narrow the query or time range for complete results",
	],
	data: {
		resultType: "streams",
		encodingFlags: ["categorize-labels"],
		result: [
			{
				stream: {
					service_name: "neon-function/api",
					severity_text: "ERROR",
				},
				values: [
					[
						"1793491200123456000",
						"error & a+b=1\nsecond line\u001b",
						{
							structuredMetadata: {
								attributes: '{"retry":true}',
							},
						},
					],
				],
			},
		],
	},
};

describe("logs loki through dist/cli.js", () => {
	let server: Server;
	let apiHost: string;
	let requests: { method?: string; url: URL; headers: IncomingHttpHeaders }[];
	let reply: { status: number; body: unknown; delayMs?: number };

	beforeEach(async () => {
		requests = [];
		reply = { status: 200, body: ENVELOPE };
		server = createServer((req, res) => {
			const url = new URL(req.url ?? "/", "http://localhost");
			requests.push({ method: req.method, url, headers: req.headers });
			res.setHeader("Content-Type", "application/json");
			if (url.pathname === "/api/v2/users/me/organizations") {
				res.end(
					JSON.stringify({ organizations: [{ id: "org-test" }] }),
				);
			} else if (url.pathname === "/api/v2/projects") {
				res.end(JSON.stringify({ projects: [{ id: "test-project" }] }));
			} else if (
				url.pathname === "/api/v2/projects/test-project/branches"
			) {
				res.end(
					JSON.stringify({
						branches: [
							{
								id: "br-main-123456",
								name: "main",
								default: true,
							},
						],
					}),
				);
			} else if (url.pathname.startsWith("/telemetry/v1/projects/")) {
				const { status, body, delayMs = 0 } = reply;
				setTimeout(() => {
					res.setHeader("Retry-After", "0");
					res.writeHead(status);
					res.end(
						typeof body === "string" ? body : JSON.stringify(body),
					);
				}, delayMs);
			} else {
				res.writeHead(404);
				res.end(
					JSON.stringify({
						message: `Unexpected route ${url.pathname}`,
					}),
				);
			}
		});
		await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
		apiHost = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v2`;
	});

	afterEach(async () => {
		server.closeAllConnections();
		await new Promise<void>((done, reject) =>
			server.close((error) => (error ? reject(error) : done())),
		);
	});

	const run = async (
		args: string[],
		code = 0,
		{
			command = ["logs", "loki"],
			authenticated = true,
			debug = false,
		} = {},
	) => {
		const result = await new Promise<{
			stdout: string;
			stderr: string;
			code: number;
		}>((done, reject) => {
			execFile(
				process.execPath,
				[
					resolve("dist/cli.js"),
					"--api-host",
					apiHost,
					...(authenticated ? ["--api-key", "test-loki-key"] : []),
					"--no-analytics",
					"--config-dir",
					resolve("../../tmp/loki-no-config"),
					"--context-file",
					resolve("../../tmp/loki-no-context"),
					...command,
					...args,
				],
				{
					env: {
						PATH: process.env.PATH,
						NO_UPDATE_NOTIFIER: "1",
						NO_COLOR: "1",
						CI: "true",
						...(debug ? { DEBUG: "1" } : {}),
					},
				},
				(error, stdout, stderr) => {
					if (error && typeof error.code !== "number") {
						reject(error);
					} else {
						done({
							stdout,
							stderr,
							code:
								typeof error?.code === "number"
									? error.code
									: 0,
						});
					}
				},
			);
		});
		expect(result.code, result.stderr).toBe(code);
		return result;
	};

	it("resolves a project and default branch, then sends an authenticated range query", async () => {
		const { stdout, stderr } = await run([
			EXPRESSION,
			"--since",
			"30m",
			"--limit",
			"200",
			"--direction",
			"forward",
		]);
		expect(JSON.parse(stdout)).toEqual(ENVELOPE);
		expect(stderr).toBe("");
		expect(requests.map(({ url }) => url.pathname)).toEqual([
			"/api/v2/users/me/organizations",
			"/api/v2/projects",
			"/api/v2/projects/test-project/branches",
			"/telemetry/v1/projects/test-project/branches/br-main-123456/loki/api/v1/query_range",
		]);
		const request = requests.at(-1)!;
		expect(request.method).toBe("GET");
		expect(request.headers.authorization).toBe("Bearer test-loki-key");
		expect(request.headers["x-loki-response-encoding-flags"]).toBe(
			"categorize-labels",
		);
		expect(request.headers["user-agent"]).toMatch(/^neonctl v/);
		expect(Object.fromEntries(request.url.searchParams)).toEqual({
			query: EXPRESSION,
			since: "30m",
			limit: "200",
			direction: "forward",
		});
	});

	it("runs the primary query and label commands through the same native API", async () => {
		const scope = [
			"--project-id",
			"test-project",
			"--branch",
			"br-test-main-123456",
		];
		const query = await run([EXPRESSION, ...scope, "--since", "30m"], 0, {
			command: ["logs", "query"],
		});
		expect(JSON.parse(query.stdout)).toEqual(ENVELOPE);
		expect(requests.at(-1)?.headers["x-loki-response-encoding-flags"]).toBe(
			"categorize-labels",
		);
		reply.body = { status: "success", data: ["service_name"] };
		const labels = await run(scope, 0, { command: ["logs", "labels"] });
		expect(JSON.parse(labels.stdout)).toEqual(reply.body);
		await run(["service_name", ...scope], 0, {
			command: ["logs", "label-values"],
		});
		expect(requests.map(({ url }) => url.pathname)).toEqual([
			"/telemetry/v1/projects/test-project/branches/br-test-main-123456/loki/api/v1/query_range",
			"/telemetry/v1/projects/test-project/branches/br-test-main-123456/loki/api/v1/labels",
			"/telemetry/v1/projects/test-project/branches/br-test-main-123456/loki/api/v1/label/service_name/values",
		]);
	});

	it("does not print LogQL filters in debug output", async () => {
		const query = '{entity_type="function"} |= "SECRET_MARKER/term"';
		const { stderr } = await run(
			[query, "--project-id", "test-project"],
			0,
			{
				command: ["logs", "query"],
				debug: true,
			},
		);
		expect(requests.at(-1)?.url.searchParams.get("query")).toBe(query);
		expect(stderr).toContain("DEBUG:");
		expect(stderr).not.toContain("SECRET_MARKER");
		expect(stderr).not.toContain(new URLSearchParams({ query }).toString());

		const selector = '{entity_type="SECRET_MARKER/term"}';
		const labels = await run(
			["--query", selector, "--project-id", "test-project"],
			0,
			{
				command: ["logs", "labels"],
				debug: true,
			},
		);
		expect(requests.at(-1)?.url.searchParams.get("query")).toBe(selector);
		expect(labels.stderr).not.toContain("SECRET_MARKER");
		expect(labels.stderr).not.toContain(
			new URLSearchParams({ query: selector }).toString(),
		);
	});

	it("preserves a log-volume matrix envelope", async () => {
		reply.body = {
			status: "success",
			data: {
				resultType: "matrix",
				result: [
					{
						metric: { service_name: "postgres" },
						values: [[1700000000, "42"]],
					},
				],
			},
		};
		const { stdout } = await run(
			[
				'sum by (service_name) (count_over_time({service_name="postgres"}[1m]))',
				"--project-id",
				"test-project",
				"--step",
				"30s",
			],
			0,
			{ command: ["logs", "query"] },
		);
		expect(JSON.parse(stdout)).toEqual(reply.body);
		expect(requests.at(-1)?.url.searchParams.get("step")).toBe("30s");
	});

	it("rejects a conflicting named value rather than silently ignoring it", async () => {
		const query = await run([EXPRESSION, "--query", "{}"], 1, {
			command: ["logs", "query"],
		});
		expect(query.stderr).toContain("query");
		const labels = await run(
			["service_name", "--name", "severity_text"],
			1,
			{ command: ["logs", "label-values"] },
		);
		expect(labels.stderr).toContain("name");
		expect(requests).toEqual([]);
	});

	it("accepts named bounds without losing nanosecond precision", async () => {
		await run([
			EXPRESSION,
			"--project-id",
			"test-project",
			"--branch",
			"br-other-branch-654321",
			"--since",
			"24h",
			"--start",
			"1793491200123456789",
			"--end",
			"1793494800123456789",
			"--limit",
			"200",
			"--direction",
			"forward",
		]);
		expect(requests).toHaveLength(1);
		expect(Object.fromEntries(requests[0].url.searchParams)).toEqual({
			query: EXPRESSION,
			since: "24h",
			start: "1793491200123456789",
			end: "1793494800123456789",
			limit: "200",
			direction: "forward",
		});
	});

	it("collapses identical repeated named flags", async () => {
		await run([EXPRESSION, "--since", "30m", "--since", "30m"]);
		expect(requests.at(-1)?.url.searchParams.get("since")).toBe("30m");
	});

	it("resolves an explicit branch name and accepts parameters before the query", async () => {
		await run([
			"--project-id",
			"test-project",
			"--branch",
			"main",
			"--since",
			"1h",
			EXPRESSION,
		]);
		expect(requests.at(-1)?.url.searchParams.get("query")).toBe(EXPRESSION);
		expect(requests.at(-1)?.url.pathname).toContain(
			"/branches/br-main-123456/",
		);
	});

	it.each([
		"labels",
		"label/service_name/values",
	])("calls %s without requiring a query and preserves the YAML envelope", async (endpoint) => {
		reply.body = {
			status: "success",
			data: ["neon-function/api"],
			warnings: ["truncated"],
		};
		const { stdout } = await run([
			"--project-id",
			"test-project",
			"--endpoint",
			endpoint,
			"--output",
			"yaml",
		]);
		expect(YAML.parse(stdout)).toEqual(reply.body);
		expect(requests.at(-1)?.url.pathname).toBe(
			`/telemetry/v1/projects/test-project/branches/br-main-123456/loki/api/v1/${endpoint}`,
		);
	});

	it("passes a selector when discovering label values", async () => {
		await run([
			"--project-id",
			"test-project",
			"--endpoint",
			"label/severity_text/values",
			'{service_name="neon-function/api"}',
			"--since",
			"6h",
		]);
		expect(Object.fromEntries(requests.at(-1)!.url.searchParams)).toEqual({
			query: '{service_name="neon-function/api"}',
			since: "6h",
		});
	});

	it.each([
		"json",
		"yaml",
	])("returns the complete Loki envelope with --output %s", async (output) => {
		const { stdout } = await run([
			EXPRESSION,
			"--project-id",
			"test-project",
			"--output",
			output,
		]);
		expect(
			output === "yaml" ? YAML.parse(stdout) : JSON.parse(stdout),
		).toEqual(ENVELOPE);
	});

	it.each([
		[[], "Pass a LogQL query"],
		[[EXPRESSION, "-f", "limit=10"], "Unknown argument"],
		[
			["--endpoint", "labels", "--limit", "10"],
			"--limit applies only to --endpoint query_range",
		],
		[
			[
				"--endpoint",
				"label/service_name/values",
				"--direction",
				"forward",
			],
			"--direction applies only to --endpoint query_range",
		],
		[
			[
				EXPRESSION,
				"--project-id",
				"..",
				"--branch",
				"br-other-branch-654321",
			],
			'Path parameter project_id cannot be ".."',
		],
		[[EXPRESSION, "--endpoint", "../../projects"], "--endpoint must be"],
		[[EXPRESSION, "--endpoint", "query"], "--endpoint must be"],
		[
			[EXPRESSION, "--endpoint", "https://example.com"],
			"--endpoint must be",
		],
		[[EXPRESSION, "--bogus"], "Unknown argument: bogus"],
		[[EXPRESSION, "--limit", "0"], "--limit must be a positive integer"],
		[[EXPRESSION, "--limit", "1.5"], "--limit must be a positive integer"],
		[[EXPRESSION, "--limit", "nope"], "--limit must be a positive integer"],
		[[EXPRESSION, "--direction", "asc"], "Invalid values"],
		[[EXPRESSION, "--output", "table"], "--output must be json or yaml"],
		[
			[EXPRESSION, "--since", "30m", "--since", "1h"],
			"--since was given more than once",
		],
		[
			[EXPRESSION, "--", "--project-id", "other"],
			"takes no arguments after",
		],
	])("rejects invalid arguments %j before any request", async (args, message) => {
		const { stdout, stderr } = await run(args, 1);
		expect(stdout).toBe("");
		expect(stderr).toContain(message);
		expect(requests).toEqual([]);
	});

	it("shows the endpoint choices and supported subset in help without authentication", async () => {
		const { stdout, stderr } = await run(["--help"], 0, {
			authenticated: false,
		});
		expect(stdout).toContain("neon logs loki [expression]");
		expect(stdout).toContain("label/<name>/values");
		expect(stdout).toContain("--since");
		expect(stdout).toContain("--start");
		expect(stdout).toContain("--end");
		expect(stdout).toContain("--limit");
		expect(stdout).toContain("--direction");
		expect(stdout.replace(/\s+/g, " ")).toContain('"forward", "backward"');
		expect(stdout).toContain("--output json (default) or yaml");
		expect(stdout).toContain("nanoseconds");
		expect(stdout).toContain("warnings");
		expect(stdout).toContain("no cursor");
		expect(stdout).toContain("log-volume");
		expect(stderr).toBe("");
		expect(requests).toEqual([]);
	});

	it("makes Loki discoverable from root and logs help without authentication", async () => {
		const options = { authenticated: false };
		const { stdout: root } = await run(["--help"], 0, {
			...options,
			command: [],
		});
		expect(root).toContain("neon logs");
		expect(root).toContain("LogQL");
		expect(root).not.toMatch(/^neon loki/m);
		const { stdout: parent } = await run(["--help"], 0, {
			...options,
			command: ["logs"],
		});
		expect(parent).toContain("neon logs loki [expression]");
		expect(parent).toContain("neon logs query");
		const { stdout: bare } = await run([], 0, {
			...options,
			command: ["logs"],
		});
		expect(bare).toBe(parent);
		const { stdout: query } = await run(["--help"], 0, {
			...options,
			command: ["logs", "query"],
		});
		expect(query).toContain("neon logs query");
		expect(requests).toEqual([]);
	});

	it("includes loki in logs shell completion without authentication", async () => {
		const { stdout } = await run(
			["--get-yargs-completions", "neon", "logs", ""],
			0,
			{ command: [], authenticated: false },
		);
		expect(stdout.split("\n")).toEqual(
			expect.arrayContaining(["query", "labels", "label-values", "loki"]),
		);
		expect(requests).toEqual([]);
	});

	it.each([
		[400, "logql: unsupported pipeline stage"],
		[422, "metadata budget exceeded"],
		[404, "telemetry is not available for this project"],
		[429, "rate limit exceeded"],
		[502, "query backend error"],
	])("surfaces a Loki %i error and exits nonzero", async (status, error) => {
		reply = { status, body: { status: "error", error } };
		const { stdout, stderr } = await run(
			[EXPRESSION, "--project-id", "test-project"],
			1,
		);
		expect(stdout).toBe("");
		expect(stderr).toContain(`ERROR: ${error}`);
	});

	it("keeps the rejected LogQL out of the error message that analytics records", async () => {
		const loki =
			'logql: unsupported pipeline stage near "| line_format \\"SECRET_MARKER\\""';
		reply = { status: 400, body: { status: "error", error: loki } };
		const apiKey = "test-loki-key";
		const failure = await handler({
			apiClient: getApiClient({ apiKey, apiHost }),
			apiKey,
			apiHost,
			output: "json",
			contextFile: resolve("../../tmp/loki-no-context"),
			projectId: "test-project",
			branch: "main",
			query: `${EXPRESSION} | line_format "SECRET_MARKER"`,
			endpoint: "query_range",
		}).catch((error: unknown) => error);

		if (!(failure instanceof NeonApiError)) throw failure;
		expect(failure.data).toEqual({ status: "error", error: loki });
		const properties = getErrorAnalyticsEventProperties(
			failure,
			"API_ERROR",
		);
		expect(properties.statusCode).toBe(400);
		expect(properties.message).toBe("Loki request failed with status 400");
		expect(properties.stack).not.toContain("SECRET_MARKER");
	});

	it("keeps an unreadable 2xx response's own error", async () => {
		reply = { status: 200, body: "not json" };
		const { stderr } = await run(
			[EXPRESSION, "--project-id", "test-project"],
			1,
		);
		expect(stderr).toContain(
			"Could not read the Neon API response (200 OK) to /telemetry/v1/projects/test-project/branches/br-main-123456/loki/api/v1/query_range: the body is not valid JSON",
		);
	});

	it("keeps a request timeout's code and message", async () => {
		reply = { status: 200, body: ENVELOPE, delayMs: 1_000 };
		const apiKey = "test-loki-key";
		const props = {
			apiClient: getApiClient({ apiKey, apiHost }),
			apiKey,
			apiHost,
			requestTimeoutMs: 50,
			output: "json" as const,
			contextFile: resolve("../../tmp/loki-no-context"),
			projectId: "test-project",
			branch: "main",
			query: EXPRESSION,
			endpoint: "query_range",
		};
		const failure = await handler(props).catch((error: unknown) => error);

		if (!(failure instanceof NeonApiError)) throw failure;
		expect(failure.code).toBe("ECONNABORTED");
		expect(failure.message).toBe("Request timed out");
	});
});
