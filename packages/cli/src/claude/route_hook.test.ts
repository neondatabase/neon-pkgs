import { spawn } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
} from "vitest";

import { createLaunchDir, type LaunchDir } from "./launch.js";
import { writeRoutingPlugin } from "./plugin.js";

const TOKEN = "nt_live_hooktoken_secret";
const PROMPT = "List three prime numbers greater than 100. SECRET-PROMPT-TEXT";
const MODELS = ["claude-sonnet-5-5", "claude-haiku-5-5", "gpt-6-2-astra"];

type Received = { url: string; headers: IncomingHttpHeaders; body: unknown };

/** A fake gateway whose answer each test sets. */
let respond: (res: import("node:http").ServerResponse) => void;
let received: Received[];
let server: Server;
let base: string;
let dir: LaunchDir;
let root: string;
let hook: string;

beforeAll(async () => {
	server = createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (c: Buffer) => chunks.push(c));
		req.on("end", () => {
			received.push({
				url: req.url ?? "",
				headers: req.headers,
				body: JSON.parse(Buffer.concat(chunks).toString() || "null"),
			});
			respond(res);
		});
	});
	await new Promise<void>((resolve) =>
		server.listen(0, "127.0.0.1", resolve),
	);
	base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	dir = await createLaunchDir();
	({ dir: root } = await writeRoutingPlugin(dir, {
		models: MODELS,
		routerName: "stable",
		pricing: {},
		node: process.execPath,
	}));
	hook = join(root, "hooks/route.mjs");
});

afterAll(async () => {
	server.closeAllConnections();
	await new Promise((resolve) => server.close(resolve));
	await dir.remove();
});

const pick =
	(model: string, rationale = "cheap enough") =>
	(res: import("node:http").ServerResponse) => {
		res.writeHead(200, { "content-type": "application/json" });
		res.end(
			JSON.stringify({
				route_selection: [
					{ route_option: { model, harness: "claude" }, params: {} },
				],
				rationale,
			}),
		);
	};

let logFile: string;
beforeEach(() => {
	received = [];
	// Each test starts from the launch state: routing on.
	writeFileSync(join(root, "state.json"), '{"enabled":true}\n');
	respond = pick("claude-haiku-5-5");
	logFile = join(
		mkdtempSync(join(tmpdir(), "neon-route-log-")),
		"sub",
		"routing.jsonl",
	);
});

const payload = (toolInput: Record<string, unknown>) => ({
	session_id: "sess-123",
	hook_event_name: "PreToolUse",
	tool_name: "Agent",
	tool_input: toolInput,
});

const runHook = (
	input: unknown,
	env: Record<string, string | undefined> = {},
	script = hook,
): Promise<{
	stdout: string;
	stderr: string;
	code: number | null;
	ms: number;
}> =>
	new Promise((resolve, reject) => {
		const started = Date.now();
		const child = spawn(process.execPath, [script], {
			env: {
				PATH: process.env.PATH,
				HOME: tmpdir(),
				NEON_CLAUDE_GATEWAY_TOKEN: TOKEN,
				NEON_CLAUDE_GATEWAY_BASE: base,
				NEON_CLAUDE_ROUTING_LOG: logFile,
				...env,
			},
			stdio: "pipe",
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
		child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
		child.on("error", reject);
		child.on("exit", (code) =>
			resolve({ stdout, stderr, code, ms: Date.now() - started }),
		);
		child.stdin.end(
			typeof input === "string" ? input : JSON.stringify(input),
		);
	});

const records = (): Record<string, unknown>[] =>
	readFileSync(logFile, "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as Record<string, unknown>);

describe("route.mjs", () => {
	test("routes a general-purpose spawn to the picked model's agent", async () => {
		// M8: no `model` here; a spawn that names one is left alone.
		const input = {
			description: "primes",
			prompt: PROMPT,
			subagent_type: "general-purpose",
			run_in_background: true,
		};
		const result = await runHook(payload(input));
		expect(result.code).toBe(0);
		expect(JSON.parse(result.stdout)).toEqual({
			hookSpecificOutput: {
				hookEventName: "PreToolUse",
				updatedInput: {
					description: "primes",
					prompt: PROMPT,
					run_in_background: true,
					subagent_type:
						"neon-smart-routing:neon-route-claude-haiku-5-5",
				},
			},
		});
	});

	test("sends the contract's request", async () => {
		await runHook(payload({ prompt: PROMPT }));
		expect(received).toHaveLength(1);
		const [request] = received;
		expect(request.url).toBe("/ai-gateway/routing/v1/routes:select");
		expect(request.headers.authorization).toBe(`Bearer ${TOKEN}`);
		expect(request.headers["content-type"]).toBe("application/json");
		expect(request.headers["user-agent"]).toMatch(
			/^neon-cli\/\d+\.\d+\.\d+\S* \(neon-claude-route\)$/,
		);
		expect(request.headers["x-claude-code-session-id"]).toBe("sess-123");
		expect(request.body).toEqual({
			route_options: MODELS.map((model) => ({
				model,
				harness: "claude",
			})),
			task: { prompt: PROMPT },
			route_selector: { router_name: "stable" },
		});
	});

	test("an empty subagent_type is routed too", async () => {
		const result = await runHook(
			payload({ prompt: PROMPT, subagent_type: "" }),
		);
		expect(
			JSON.parse(result.stdout).hookSpecificOutput.updatedInput
				.subagent_type,
		).toBe("neon-smart-routing:neon-route-claude-haiku-5-5");
	});

	test("logs a decision record without the prompt or token", async () => {
		respond = pick("gpt-6-2-astra", "x".repeat(500));
		await runHook(payload({ prompt: PROMPT }));
		const [record] = records();
		expect(record).toEqual({
			ts: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
			session_id: "sess-123",
			subagent_type_in: null,
			prompt_sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
			prompt_len: PROMPT.length,
			offered: MODELS,
			picked: "gpt-6-2-astra",
			rationale: "x".repeat(200),
			latency_ms: expect.any(Number),
			outcome: "routed",
			parent_model: null,
			est_cost_picked_usd: null,
			est_cost_parent_usd: null,
		});
		const raw = readFileSync(logFile, "utf8");
		expect(raw).not.toContain("SECRET-PROMPT-TEXT");
		expect(raw).not.toContain(TOKEN);
		expect(statSync(join(logFile, "..")).mode & 0o777).toBe(0o700);
	});

	test.for([
		["no prompt", { description: "x" }, "skipped:no_prompt"],
		["an empty prompt", { prompt: "  " }, "skipped:no_prompt"],
		[
			"a named subagent",
			{ prompt: PROMPT, subagent_type: "Explore" },
			"skipped:subagent_type",
		],
		[
			"an already routed subagent",
			{
				prompt: PROMPT,
				subagent_type: "neon-smart-routing:neon-route-claude-haiku-5-5",
			},
			"skipped:already_routed",
		],
		[
			"a spawn with an explicit model (M8)",
			{ prompt: PROMPT, subagent_type: "general-purpose", model: "opus" },
			"skipped:explicit_model",
		],
	] as const)("skips %s", async ([, input, outcome]) => {
		const result = await runHook(payload(input));
		expect(result).toMatchObject({ code: 0, stdout: "" });
		expect(received).toHaveLength(0);
		expect(records()[0].outcome).toBe(outcome);
	});

	test.for([
		["NEON_CLAUDE_GATEWAY_TOKEN"],
		["NEON_CLAUDE_GATEWAY_BASE"],
	])("skips without %s", async ([name]) => {
		const result = await runHook(payload({ prompt: PROMPT }), {
			[name]: undefined,
		});
		expect(result).toMatchObject({ code: 0, stdout: "" });
		expect(received).toHaveLength(0);
		expect(records()[0].outcome).toBe("skipped:no_gateway_env");
	});

	test("a pick that was not offered changes nothing", async () => {
		respond = pick("claude-opus-5-5");
		const result = await runHook(payload({ prompt: PROMPT }));
		expect(result).toMatchObject({ code: 0, stdout: "" });
		expect(records()[0]).toMatchObject({
			outcome: "error:unoffered_pick",
			picked: null,
		});
	});

	test.for([[404], [429], [502]])("HTTP %i changes nothing", async ([
		status,
	]) => {
		respond = (res) => {
			res.writeHead(status, { "content-type": "application/json" });
			res.end('{"error":{"message":"nope"}}');
		};
		const result = await runHook(payload({ prompt: PROMPT }));
		expect(result).toMatchObject({ code: 0, stdout: "" });
		expect(records()[0].outcome).toBe(`error:http_${status}`);
	});

	test("a malformed answer changes nothing", async () => {
		respond = (res) => {
			res.writeHead(200, { "content-type": "application/json" });
			res.end("not json");
		};
		const result = await runHook(payload({ prompt: PROMPT }));
		expect(result).toMatchObject({ code: 0, stdout: "" });
		expect(records()[0].outcome).toBe("error:invalid_response");
	});

	test("a timeout changes nothing and ends promptly", async () => {
		respond = () => {}; // never answers
		const result = await runHook(payload({ prompt: PROMPT }), {
			NEON_CLAUDE_ROUTE_TIMEOUT_MS: "300",
		});
		expect(result).toMatchObject({ code: 0, stdout: "" });
		expect(result.ms).toBeLessThan(5000);
		expect(records()[0].outcome).toBe("error:timeout");
	});

	test("an unreachable gateway changes nothing", async () => {
		const result = await runHook(payload({ prompt: PROMPT }), {
			NEON_CLAUDE_GATEWAY_BASE: "http://127.0.0.1:1",
		});
		expect(result).toMatchObject({ code: 0, stdout: "" });
		expect(records()[0].outcome).toBe("error:network");
	});

	test("bad stdin changes nothing", async () => {
		const result = await runHook("{not json");
		expect(result).toMatchObject({ code: 0, stdout: "" });
		expect(records()[0].outcome).toBe("error:bad_input");
	});

	test("an unwritable log still routes", async () => {
		// A log path under a regular file cannot be created.
		const file = join(
			mkdtempSync(join(tmpdir(), "neon-route-log-")),
			"file",
		);
		writeFileSync(file, "");
		const result = await runHook(payload({ prompt: PROMPT }), {
			NEON_CLAUDE_ROUTING_LOG: join(file, "x.jsonl"),
		});
		expect(result.code).toBe(0);
		expect(
			JSON.parse(result.stdout).hookSpecificOutput.updatedInput
				.subagent_type,
		).toBe("neon-smart-routing:neon-route-claude-haiku-5-5");
	});
	test("a disabled state skips routing", async () => {
		writeFileSync(join(root, "state.json"), '{"enabled":false}\n');
		const result = await runHook(payload({ prompt: PROMPT }));
		expect(result).toMatchObject({ code: 0, stdout: "" });
		expect(received).toHaveLength(0);
		expect(records()[0]).toMatchObject({
			outcome: "skipped:disabled",
			picked: null,
		});
	});

	test.for([
		["a missing state file", undefined],
		["a malformed state file", "{not json"],
		["a state file without a boolean", '{"enabled":"no"}'],
	] as const)("%s means routing is on", async ([, content]) => {
		const state = join(root, "state.json");
		if (content === undefined) rmSync(state);
		else writeFileSync(state, content);
		const result = await runHook(payload({ prompt: PROMPT }));
		expect(
			JSON.parse(result.stdout).hookSpecificOutput.updatedInput
				.subagent_type,
		).toBe("neon-smart-routing:neon-route-claude-haiku-5-5");
		expect(records()[0].outcome).toBe("routed");
	});

	test("records the router's cost estimates for the pick and the parent model", async () => {
		const explanation = {
			selected_model: "gpt-6-2-astra",
			summary: "s",
			models: [
				{
					id: "claude-sonnet-5-5",
					estimated_cost_usd: 0.0519,
					selected: false,
				},
				{
					id: "gpt-6-2-astra",
					estimated_cost_usd: 0.0465,
					selected: true,
				},
				{
					id: "claude-haiku-5-5",
					estimated_cost_usd: 0.0123,
					selected: false,
				},
			],
		};
		respond = (res) => {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					route_selection: [
						{
							route_option: {
								model: "gpt-6-2-astra",
								harness: "claude",
							},
							// The gateway sends the explanation as a JSON string.
							params: {
								routing_explanation:
									JSON.stringify(explanation),
							},
						},
					],
					rationale: "r",
				}),
			);
		};
		// The parent model is the lead's latest model in the transcript.
		const transcript = join(
			mkdtempSync(join(tmpdir(), "neon-route-tx-")),
			"t.jsonl",
		);
		writeFileSync(
			transcript,
			[
				{
					type: "assistant",
					message: { id: "m1", model: "system.ai.claude-opus-5-5" },
				},
				{
					type: "assistant",
					message: { id: "m2", model: "system.ai.claude-sonnet-5-5" },
				},
				{
					type: "assistant",
					isSidechain: true,
					message: { id: "m3", model: "gpt-6-luna" },
				},
			]
				.map((line) => JSON.stringify(line))
				.join("\n"),
		);
		await runHook({
			...payload({ prompt: PROMPT }),
			transcript_path: transcript,
		});
		expect(records()[0]).toMatchObject({
			outcome: "routed",
			picked: "gpt-6-2-astra",
			parent_model: "claude-sonnet-5-5",
			est_cost_picked_usd: 0.0465,
			est_cost_parent_usd: 0.0519,
		});
	});

	test("a missing menu.json changes nothing (m1)", async () => {
		const menu = join(root, "menu.json");
		const saved = readFileSync(menu, "utf8");
		rmSync(menu);
		try {
			const result = await runHook(payload({ prompt: PROMPT }));
			expect(result).toMatchObject({ code: 0, stdout: "", stderr: "" });
			expect(received).toHaveLength(0);
			expect(records()[0].outcome).toBe("error:menu");
		} finally {
			writeFileSync(menu, saved, { mode: 0o600 });
		}
	});

	test("without NEON_CLAUDE_ROUTING_LOG it writes no log, and nothing under ~/.neon (M4)", async () => {
		const home = mkdtempSync(join(tmpdir(), "neon-route-home-"));
		const result = await runHook(payload({ prompt: PROMPT }), {
			HOME: home,
			NEON_CLAUDE_ROUTING_LOG: undefined,
		});
		expect(
			JSON.parse(result.stdout).hookSpecificOutput.updatedInput
				.subagent_type,
		).toBe("neon-smart-routing:neon-route-claude-haiku-5-5");
		expect(existsSync(join(home, ".neon"))).toBe(false);
	});

	test("a reader that closed stdout early is not a crash (m8)", async () => {
		const child = spawn(process.execPath, [hook], {
			env: {
				PATH: process.env.PATH,
				NEON_CLAUDE_GATEWAY_TOKEN: TOKEN,
				NEON_CLAUDE_GATEWAY_BASE: base,
				NEON_CLAUDE_ROUTING_LOG: logFile,
			},
			stdio: "pipe",
		});
		let stderr = "";
		child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
		child.stdout.destroy();
		child.stdin.end(JSON.stringify(payload({ prompt: PROMPT })));
		const code = await new Promise((resolve) => child.on("exit", resolve));
		expect(code).toBe(0);
		expect(stderr).not.toContain("EPIPE");
	});

	test("the parent model keeps a databricks- prefix; only system.ai. is the gateway's (M6)", async () => {
		const transcript = join(
			mkdtempSync(join(tmpdir(), "neon-route-tx-")),
			"t.jsonl",
		);
		writeFileSync(
			transcript,
			JSON.stringify({
				type: "assistant",
				message: {
					id: "m1",
					model: "system.ai.databricks-claude-sonnet-5-5",
				},
			}),
		);
		await runHook({
			...payload({ prompt: PROMPT }),
			transcript_path: transcript,
		});
		expect(records()[0].parent_model).toBe("databricks-claude-sonnet-5-5");
	});

	test("without a transcript, the parent model comes from ANTHROPIC_MODEL", async () => {
		await runHook(payload({ prompt: PROMPT }), {
			ANTHROPIC_MODEL: "claude-sonnet-5-5",
		});
		expect(records()[0]).toMatchObject({
			parent_model: "claude-sonnet-5-5",
			est_cost_picked_usd: null,
			est_cost_parent_usd: null,
		});
	});
});

describe("orchestrator.mjs", () => {
	const orchestrator = () => join(root, "hooks/orchestrator.mjs");
	const start = {
		session_id: "sess-9",
		transcript_path: "/x/sess-9.jsonl",
		hook_event_name: "SessionStart",
		source: "startup",
	};

	test("injects the workflow and remembers the session for /smart-router", async () => {
		rmSync(join(root, "session.json"), { force: true });
		const result = await runHook(start, {}, orchestrator());
		expect(result.code).toBe(0);
		expect(
			JSON.parse(result.stdout).hookSpecificOutput.additionalContext,
		).toContain("neon-orchestrator");
		expect(
			JSON.parse(readFileSync(join(root, "session.json"), "utf8")),
		).toEqual({
			session_id: "sess-9",
			transcript_path: "/x/sess-9.jsonl",
		});
		expect(statSync(join(root, "session.json")).mode & 0o777).toBe(0o600);
	});

	test("injects nothing while routing is off", async () => {
		writeFileSync(join(root, "state.json"), '{"enabled":false}');
		const result = await runHook(start, {}, orchestrator());
		expect(result).toMatchObject({ code: 0, stdout: "" });
		expect(existsSync(join(root, "session.json"))).toBe(true);
	});

	test("the injected workflow leaves out the skill's attribution comment (m9)", async () => {
		const result = await runHook(start, {}, orchestrator());
		const context: string = JSON.parse(result.stdout).hookSpecificOutput
			.additionalContext;
		expect(context).not.toContain("<!--");
		expect(context).not.toContain("Copyright");
		expect(context).toContain("neon-orchestrator");
	});

	test("bad stdin still injects the workflow", async () => {
		const result = await runHook("nope", {}, orchestrator());
		expect(result.code).toBe(0);
		expect(result.stdout).toContain("additionalContext");
	});
});
