import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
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

const TOKEN = "nt_live_scripttoken_secret";
const SECRET_PROMPT = "SECRET-PROMPT-TEXT do the thing";
const SESSION = "sess-1";
const MODELS = ["claude-sonnet-5-5", "gpt-6-1-terra", "claude-haiku-5-5"];

/** Per-token USD prices, in the gateway's `/anthropic/v1/models` `pricing` shape. */
const PRICING = {
	"claude-sonnet-5-5": {
		prompt: "0.000002",
		completion: "0.00001",
		input_cache_read: "0.0000002",
		input_cache_write: "0.0000025",
	},
	"gpt-6-1-terra": {
		prompt: "0.000001",
		completion: "0.000005",
		input_cache_read: "0.00000005",
		input_cache_write: "0.00000125",
		overrides: [
			{
				min_prompt_tokens: 272000,
				prompt: "0.000002",
				completion: "0.0000075",
			},
		],
	},
	"claude-haiku-5-5": {
		prompt: "0.0000001",
		completion: "0.0000005",
		input_cache_read: "0.00000001",
		input_cache_write: "0.000000125",
	},
	// No cache-write rate: a response that wrote cache cannot be priced.
	"glm-5-3-flash": { prompt: "0.00000015", completion: "0.0000005" },
};

const HOURS_AGO = Date.now() - 2.5 * 3600 * 1000;
const at = (seconds: number) =>
	new Date(HOURS_AGO + seconds * 1000).toISOString();

const usage = (
	input: number,
	output: number,
	cacheRead = 0,
	cacheWrite = 0,
) => ({
	input_tokens: input,
	output_tokens: output,
	cache_read_input_tokens: cacheRead,
	cache_creation_input_tokens: cacheWrite,
});

const assistant = (
	id: string,
	model: string,
	seconds: number,
	tokens: ReturnType<typeof usage>,
	extra: Record<string, unknown> = {},
	content: unknown[] = [{ type: "text", text: "ok" }],
) => ({
	type: "assistant",
	timestamp: at(seconds),
	...extra,
	message: { id, model, role: "assistant", content, usage: tokens },
});

const jsonl = (lines: unknown[]) =>
	lines.map((line) => JSON.stringify(line)).join("\n") + "\n";

/**
 * The fixture session, priced by hand (USD):
 * - main m1 (sonnet): 1000 in × 2e-6 + 2000 cache write × 2.5e-6 + 100 out × 1e-5 = 0.008
 * - main m2 (sonnet, two transcript lines for one response; the last counts):
 *   10 × 2e-6 + 3000 cache read × 2e-7 + 500 × 1e-5 = 0.00562
 * - routed child c1 on gpt-6-1-terra: 20000 × 1e-6 + 4000 × 5e-6 + 10000 × 5e-8 = 0.0405;
 *   at the parent's sonnet prices: 20000 × 2e-6 + 4000 × 1e-5 + 10000 × 2e-7 = 0.082
 * - unrouted Explore child u1 on haiku: 1000 × 1e-7 + 1000 × 5e-7 = 0.0006, in both totals
 * Actual 0.05472, baseline 0.09622, saved 0.0415 = 43% of the baseline.
 */
const writeSession = (root: string, mainExtra: unknown[] = []) => {
	const projects = mkdtempSync(join(tmpdir(), "neon-router-tx-"));
	const transcript = join(projects, `${SESSION}.jsonl`);
	writeFileSync(
		transcript,
		jsonl([
			{
				type: "user",
				timestamp: at(0),
				message: { role: "user", content: SECRET_PROMPT },
			},
			assistant(
				"m1",
				"system.ai.claude-sonnet-5-5",
				1,
				usage(1000, 100, 0, 2000),
			),
			assistant(
				"m2",
				"system.ai.claude-sonnet-5-5",
				5,
				usage(10, 1, 3000, 0),
			),
			assistant(
				"m2",
				"system.ai.claude-sonnet-5-5",
				5,
				usage(10, 500, 3000, 0),
				{},
				[
					{
						type: "tool_use",
						id: "T1",
						name: "Agent",
						input: { prompt: SECRET_PROMPT },
					},
					{
						type: "tool_use",
						id: "T2",
						name: "Agent",
						input: { prompt: SECRET_PROMPT },
					},
				],
			),
			{
				type: "user",
				timestamp: at(6),
				toolUseResult: { status: "async_launched", agentId: "c1" },
				message: {
					role: "user",
					content: [
						{
							type: "tool_result",
							tool_use_id: "T1",
							content: "launched",
						},
					],
				},
			},
			{
				type: "user",
				timestamp: at(30),
				message: {
					role: "user",
					content: [
						{
							type: "tool_result",
							tool_use_id: "T2",
							content: "done",
						},
					],
				},
			},
			{
				type: "user",
				timestamp: at(40),
				message: {
					role: "user",
					content:
						"<task-notification>\n<task-id>c1</task-id>\n<status>completed</status>\n</task-notification>",
				},
			},
			{
				type: "assistant",
				timestamp: at(41),
				message: { id: "x", model: "<synthetic>", usage: usage(0, 0) },
			},
			...mainExtra,
		]),
	);
	const subagents = join(projects, SESSION, "subagents");
	mkdirSync(subagents, { recursive: true });
	writeFileSync(
		join(subagents, "agent-c1.meta.json"),
		JSON.stringify({
			agentType: "neon-smart-routing:neon-route-gpt-6-1-terra",
		}),
	);
	writeFileSync(
		join(subagents, "agent-c1.jsonl"),
		jsonl([
			{
				type: "user",
				isSidechain: true,
				timestamp: at(7),
				message: { role: "user", content: SECRET_PROMPT },
			},
			assistant(
				"c1-r1",
				"gpt-6-1-terra",
				10,
				usage(20000, 4000, 10000, 0),
				{ isSidechain: true },
			),
		]),
	);
	writeFileSync(
		join(subagents, "agent-u1.meta.json"),
		JSON.stringify({ agentType: "Explore" }),
	);
	writeFileSync(
		join(subagents, "agent-u1.jsonl"),
		jsonl([
			assistant(
				"u1-r1",
				"system.ai.claude-haiku-5-5",
				20,
				usage(1000, 1000),
				{ isSidechain: true },
			),
		]),
	);
	writeFileSync(
		join(root, "session.json"),
		JSON.stringify({ session_id: SESSION, transcript_path: transcript }),
	);
	return { transcript, subagents };
};

const ROUTED_1 = {
	ts: at(6),
	session_id: SESSION,
	subagent_type_in: "general-purpose",
	prompt_sha256: "a".repeat(64),
	prompt_len: 31,
	offered: MODELS,
	picked: "gpt-6-1-terra",
	rationale: "Selected gpt-6-1-terra. Chosen by the escalation rule.",
	latency_ms: 2408,
	outcome: "routed",
	parent_model: "claude-sonnet-5-5",
	est_cost_picked_usd: 0.0465,
	est_cost_parent_usd: 0.0519,
};
const ROUTING_LINES = [
	JSON.stringify(ROUTED_1),
	JSON.stringify({
		...ROUTED_1,
		ts: at(8),
		outcome: "skipped:subagent_type",
		picked: null,
	}),
	JSON.stringify({
		...ROUTED_1,
		session_id: "other",
		picked: "claude-haiku-5-5",
	}),
	JSON.stringify({
		...ROUTED_1,
		ts: new Date(Date.now() - 30_000).toISOString(),
		picked: "claude-haiku-5-5",
		latency_ms: 900,
		est_cost_picked_usd: null,
		est_cost_parent_usd: null,
	}),
	"{garbage",
];
const lineId = (line: string) =>
	createHash("sha256").update(line).digest("hex").slice(0, 8);

let dir: LaunchDir;
let root: string;
let logFile: string;

beforeAll(async () => {
	dir = await createLaunchDir();
	({ dir: root } = await writeRoutingPlugin(dir, {
		models: MODELS,
		routerName: "stable",
		pricing: PRICING,
		node: process.execPath,
	}));
});

afterAll(async () => {
	await dir.remove();
});

beforeEach(() => {
	writeFileSync(join(root, "state.json"), '{"enabled":true}\n');
	logFile = join(
		mkdtempSync(join(tmpdir(), "neon-router-log-")),
		"routing.jsonl",
	);
	writeFileSync(logFile, ROUTING_LINES.join("\n") + "\n");
});

const run = (
	script: string,
	args: string[],
	stdin = "",
	env: Record<string, string | undefined> = {},
): Promise<{ stdout: string; stderr: string; code: number | null }> =>
	new Promise((resolve, reject) => {
		const child = spawn(
			process.execPath,
			[join(root, "scripts", script), ...args],
			{
				env: {
					PATH: process.env.PATH,
					HOME: tmpdir(),
					NEON_CLAUDE_GATEWAY_TOKEN: TOKEN,
					NEON_CLAUDE_ROUTING_LOG: logFile,
					...env,
				},
				stdio: "pipe",
			},
		);
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
		child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
		child.on("error", reject);
		child.on("exit", (code) => resolve({ stdout, stderr, code }));
		child.stdin.end(stdin);
	});

/** `/smart-router <args>`: the skill passes the arguments as one single-quoted word. */
const smartRouter = async (args: string) => {
	const result = await run("smart-router.mjs", [args]);
	expect(result.code).toBe(0);
	expect(result.stdout).not.toContain(TOKEN);
	expect(result.stdout).not.toContain("SECRET-PROMPT");
	return result.stdout.trimEnd();
};

const state = () => JSON.parse(readFileSync(join(root, "state.json"), "utf8"));

const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");

describe("smart-router.mjs", () => {
	test("off and on toggle the state, with ug's CLI replies", async () => {
		// ug's CLI (cli.py:4395-4396) prints them with print_success's check mark.
		expect(await smartRouter("off")).toBe(
			"✔ Smart Router is off for this session",
		);
		expect(state()).toEqual({ enabled: false });
		expect(await smartRouter("off")).toBe(
			"✔ Smart Router is already off for this session",
		);
		expect(await smartRouter(" ON ")).toBe(
			"✔ Smart Router is on for this session",
		);
		expect(state()).toEqual({ enabled: true });
		expect(await smartRouter("on")).toBe(
			"✔ Smart Router is already on for this session",
		);
	});

	test.for([
		[""],
		["status"],
		["on off"],
	])("%j prints the usage line", async ([args]) => {
		expect(await smartRouter(args)).toBe(
			"Usage: /smart-router on|off|logs|usage",
		);
	});

	test("usage is ug's text report, with the hand-priced totals", async () => {
		writeSession(root);
		// The expected text is what ug's render_usage_report prints for these figures.
		expect(await smartRouter("usage")).toBe(
			[
				"Smart Routing usage",
				"Completed turns; current command excluded.",
				"Actual estimated cost:   $0.0547",
				"Baseline estimated cost: $0.0962",
				"Est. saved: $0.04 (43%)",
				"",
				"Requests (newest last)",
				" When   Model             Baseline          Would cost Actual    Saved   ",
				" 2h ago claude-sonnet-5-5 claude-sonnet-5-5 $0.008000  $0.008000 $0.0000 ",
				" 2h ago claude-sonnet-5-5 claude-sonnet-5-5 $0.005620  $0.005620 $0.0000 ",
				" 2h ago gpt-6-1-terra     claude-sonnet-5-5 $0.0820    $0.0405   $0.0415 ",
				" 2h ago claude-haiku-5-5  claude-haiku-5-5  $0.000600  $0.000600 $0.0000 ",
				"",
				"Usage by model",
				"claude-sonnet-5-5 ($0.0136)",
				"  1,010 input, 600 output, 3,000 cache read, 2,000 cache write",
				"gpt-6-1-terra ($0.0405)",
				"  20,000 input, 4,000 output, 10,000 cache read, 0 cache write",
				"claude-haiku-5-5 ($0.000600)",
				"  1,000 input, 1,000 output, 0 cache read, 0 cache write",
			].join("\n"),
		);
	});

	test("usage before any response", async () => {
		const projects = mkdtempSync(join(tmpdir(), "neon-router-tx-"));
		const transcript = join(projects, "empty.jsonl");
		writeFileSync(transcript, "");
		writeFileSync(
			join(root, "session.json"),
			JSON.stringify({
				session_id: SESSION,
				transcript_path: transcript,
			}),
		);
		expect(await smartRouter("usage")).toBe(
			"Smart Routing usage\nCompleted turns; current command excluded.\nNo completed requests yet. Run a task to see costs and savings.",
		);
	});

	test.for([
		["routing is off", "off"],
		["a used token class has no price", "unpriced"],
		["there is no session yet", "nosession"],
		["nothing has a cost", "free"],
	] as const)("usage is unavailable when %s", async ([, kind]) => {
		if (kind === "off") {
			writeSession(root);
			writeFileSync(join(root, "state.json"), '{"enabled":false}');
		} else if (kind === "unpriced") {
			const { subagents } = writeSession(root);
			writeFileSync(
				join(subagents, "agent-g1.jsonl"),
				jsonl([
					assistant("g1", "glm-5-3-flash", 25, usage(10, 10, 0, 50), {
						isSidechain: true,
					}),
				]),
			);
		} else if (kind === "free") {
			const projects = mkdtempSync(join(tmpdir(), "neon-router-tx-"));
			const transcript = join(projects, "free.jsonl");
			writeFileSync(
				transcript,
				jsonl([
					assistant(
						"m0",
						"system.ai.claude-sonnet-5-5",
						1,
						usage(0, 0),
					),
				]),
			);
			writeFileSync(
				join(root, "session.json"),
				JSON.stringify({
					session_id: SESSION,
					transcript_path: transcript,
				}),
			);
		} else {
			writeFileSync(join(root, "session.json"), "{");
		}
		expect(await smartRouter("usage")).toBe(
			"A Smart Routing usage estimate is not available yet. It requires savings enabled in a fresh session, complete usage and current endpoint prices.",
		);
	});

	test("a long-context response uses the gateway's override prices", async () => {
		const { subagents } = writeSession(root);
		// 300000 prompt tokens is over gpt-6-1-terra's 272000 override:
		// 300000 × 2e-6 + 1000 × 7.5e-6 = 0.6075; at sonnet prices 0.6 + 0.01 = 0.61.
		writeFileSync(
			join(subagents, "agent-c1.jsonl"),
			jsonl([
				assistant("c1-r1", "gpt-6-1-terra", 10, usage(300000, 1000), {
					isSidechain: true,
				}),
			]),
		);
		const out = await smartRouter("usage");
		expect(out).toContain("gpt-6-1-terra ($0.6075)");
		expect(
			out
				.split("\n")
				.map((line) => line.trim().split(/\s+/))
				.find((row) => row[2] === "gpt-6-1-terra"),
		).toEqual([
			"2h",
			"ago",
			"gpt-6-1-terra",
			"claude-sonnet-5-5",
			"$0.6100",
			"$0.6075",
			"$0.002500",
		]);
	});

	test("logs is ug's --format table box of this session's routed subagents", async () => {
		writeSession(root);
		const out = await smartRouter("logs");
		const border = "─".repeat(75);
		const row = (cells: string) => `│ ${cells.padEnd(73)} │`;
		const id0 = lineId(ROUTING_LINES[0]);
		const id3 = lineId(ROUTING_LINES[3]);
		expect(out).toBe(
			[
				"2 routed subagents this session (showing last 2)",
				"",
				`┌${border}┐`,
				row(
					"ID        WHEN      TASK                   MODEL             ROUTING",
				),
				row(
					`${id0}  2h ago    (prompt not recorded)  gpt-6-1-terra     2408 ms`,
				),
				row(
					`${id3}  just now  (prompt not recorded)  claude-haiku-5-5  900 ms `,
				),
				`└${border}┘`,
				"Show one: /smart-router logs --id <ID>",
			].join("\n"),
		);
		expect(out).not.toContain("&#");
	});

	test("logs --id is ug's --format table detail, plus the router's cost estimates", async () => {
		writeSession(root);
		const id = lineId(ROUTING_LINES[0]);
		const out = await smartRouter(`logs --id ${id.slice(0, 6)}`);
		const border = "─".repeat(75);
		const row = (text: string) => `│ ${text.padEnd(73)} │`;
		expect(out).toBe(
			[
				`┌${border}┐`,
				row(`Routing decision ${id} · 2h ago`),
				row(""),
				row("Prompt preview:  (prompt not recorded)"),
				row("Agent type:      general-purpose"),
				row("Selected:        gpt-6-1-terra"),
				row("Routing time:    2.4s"),
				row(
					"Rationale:       Selected gpt-6-1-terra. Chosen by the escalation rule.",
				),
				row(""),
				row("Candidates"),
				row("  ○ claude-sonnet-5-5 · Est. cost: 0.0519 USD"),
				row("  ● gpt-6-1-terra  (selected) · Est. cost: 0.0465 USD"),
				row("  ○ claude-haiku-5-5"),
				`└${border}┘`,
				"Back to the list: /smart-router logs",
			].join("\n"),
		);
		expect(out).not.toContain("&#");
	});

	const ID_HINT =
		"Ask for an ID from the table: an ID is 4 to 32 hex characters (0-9a-f). See /smart-router logs";
	test.for([
		["zz", ID_HINT],
		["abc", ID_HINT],
		["ABCD", ID_HINT],
		["a".repeat(33), ID_HINT],
		["ffffffff", "error: decision not found"],
	])("logs --id %s", async ([id, message]) => {
		writeSession(root);
		expect(await smartRouter(`logs --id ${id}`)).toBe(message);
	});

	test("logs with nothing routed", async () => {
		writeFileSync(logFile, "");
		writeSession(root);
		const border = "─".repeat(75);
		expect(await smartRouter("logs")).toBe(
			[
				`┌${border}┐`,
				`│ ${"No routed subagents recorded this session yet.".padEnd(73)} │`,
				`└${border}┘`,
			].join("\n"),
		);
	});

	test.for([
		["lib.mjs"],
		["smart-router.mjs"],
		["statusline.mjs"],
	])("%s carries the ug attribution header", ([script]) => {
		const header = readFileSync(join(root, "scripts", script), "utf8")
			.split("\n")
			.filter((line) => line.startsWith("//"))
			.slice(0, 4)
			.join("\n");
		expect(header).toContain("databricks/unity-gateway");
		expect(header).toContain("Copyright (2026) Databricks, Inc.");
		expect(header).toContain("Apache License, Version 2.0");
	});
});

describe("statusline.mjs", () => {
	const statusline = async (stdin: string) => {
		const result = await run("statusline.mjs", [], stdin);
		expect(result.code).toBe(0);
		expect(result.stderr).toBe("");
		expect(result.stdout).not.toContain("\n");
		return result.stdout;
	};
	const input = (transcript: string) =>
		JSON.stringify({
			session_id: SESSION,
			transcript_path: transcript,
			model: { id: "claude-sonnet-5-5" },
		});

	test("ON, with the session's savings", async () => {
		const { transcript } = writeSession(root);
		const out = await statusline(input(transcript));
		expect(plain(out)).toBe(
			"neon smart router  ON  — routing subagents  savings: $0.04 ",
		);
		// The savings segment is ug's: bold black on green.
		expect(out).toContain("\x1b[1;30;42m savings: $0.04 \x1b[0m");
		// A cached second run gives the same line.
		expect(await statusline(input(transcript))).toBe(out);
	});

	test("counts running subagents", async () => {
		const { transcript } = writeSession(root, [
			assistant(
				"m3",
				"system.ai.claude-sonnet-5-5",
				50,
				usage(1, 1),
				{},
				[{ type: "tool_use", id: "T3", name: "Agent", input: {} }],
			),
		]);
		expect(plain(await statusline(input(transcript)))).toContain(
			"— routing subagents · 1 subagent running ",
		);
	});

	test("a completion notice written before the launch result still ends the subagent", async () => {
		// Seen in Claude Code 2.1.325: the queue-operation notice precedes the tool_result line.
		const { transcript } = writeSession(root, [
			assistant(
				"m4",
				"system.ai.claude-sonnet-5-5",
				60,
				usage(1, 1),
				{},
				[{ type: "tool_use", id: "T4", name: "Agent", input: {} }],
			),
			{
				type: "queue-operation",
				timestamp: at(61),
				content:
					"<task-notification>\n<task-id>z4</task-id>\n<status>failed</status>\n</task-notification>",
			},
			{
				type: "user",
				timestamp: at(61),
				toolUseResult: { status: "async_launched", agentId: "z4" },
				message: {
					role: "user",
					content: [
						{
							type: "tool_result",
							tool_use_id: "T4",
							content: "launched",
						},
					],
				},
			},
		]);
		expect(plain(await statusline(input(transcript)))).not.toContain(
			"running",
		);
	});

	test("OFF, with the way back and no amount", async () => {
		const { transcript } = writeSession(root);
		writeFileSync(join(root, "state.json"), '{"enabled":false}');
		expect(plain(await statusline(input(transcript)))).toBe(
			"neon smart router  OFF  — Reenable with '/smart-router on'",
		);
	});

	test("no savings segment until routing changed a model", async () => {
		const projects = mkdtempSync(join(tmpdir(), "neon-router-tx-"));
		const transcript = join(projects, "main-only.jsonl");
		writeFileSync(
			transcript,
			jsonl([
				assistant(
					"m1",
					"system.ai.claude-sonnet-5-5",
					1,
					usage(1000, 100),
				),
			]),
		);
		expect(plain(await statusline(input(transcript)))).toBe(
			"neon smart router  ON  — routing subagents",
		);
	});

	test.for([
		["{not json"],
		[""],
		['{"session_id":7,"transcript_path":"/nope"}'],
	])("garbage stdin %j gives the plain state line", async ([stdin]) => {
		expect(plain(await statusline(stdin))).toBe(
			"neon smart router  ON  — routing subagents",
		);
	});
});

describe("the /smart-router command line (M2)", () => {
	/** What Claude Code runs for `/smart-router <typed>`: the skill's ```! block, substituted. */
	const typed = (text: string) => {
		const skill = readFileSync(
			join(root, "skills/smart-router/SKILL.md"),
			"utf8",
		);
		const block = /```!\n([\s\S]*?)\n```/.exec(skill)?.[1];
		if (!block) throw new Error(`no shell block in ${skill}`);
		return execFileSync(
			"bash",
			["-c", block.split("$ARGUMENTS").join(text)],
			{
				env: {
					PATH: process.env.PATH,
					HOME: tmpdir(),
					NEON_CLAUDE_ROUTING_LOG: logFile,
				},
			},
		)
			.toString()
			.trimEnd();
	};

	test("typed arguments reach the script", () => {
		expect(typed("off")).toBe("✔ Smart Router is off for this session");
		expect(state()).toEqual({ enabled: false });
		expect(typed("  ON ")).toBe("✔ Smart Router is on for this session");
	});

	test.for([
		["a quote", "on'"],
		["a semicolon", "logs; touch MARKER"],
		["a command substitution", "$(touch MARKER)"],
		["backticks", "`touch MARKER`"],
		// biome-ignore lint/suspicious/noTemplateCurlyInString: a shell payload, not a template.
		["a variable", "${HOME}"],
		["a newline", "on\ntouch MARKER"],
	])("%s is text, not shell", ([, payload]) => {
		const marker = join(
			mkdtempSync(join(tmpdir(), "neon-sr-inject-")),
			"x",
		);
		expect(typed(payload.split("MARKER").join(marker))).toBe(
			"Usage: /smart-router on|off|logs|usage",
		);
		expect(existsSync(marker)).toBe(false);
		expect(state()).toEqual({ enabled: true });
	});
});

describe("logs detail wrapping (r1)", () => {
	test("a word longer than the box breaks across lines like textwrap", async () => {
		writeSession(root);
		const word = `${"abcdefghij".repeat(15)}END`;
		const line = JSON.stringify({
			...ROUTED_1,
			rationale: `See ${word} now`,
		});
		writeFileSync(logFile, `${line}\n`);
		const out = await smartRouter(`logs --id ${lineId(line)}`);
		const box = out.split("\n").filter((row) => row.startsWith("│"));
		for (const row of box) expect(row).toHaveLength(77);
		const rationale = box
			.map((row) => row.slice(2, -2).trimEnd())
			.filter(
				(row, i, rows) =>
					rows.findIndex((r) => r.startsWith("Rationale:")) <= i,
			)
			.slice(0, 4)
			.map((row) => row.slice(17))
			.join("");
		expect(rationale).toContain(word);
	});
});

describe("the generated scripts (M4, M6, M7)", () => {
	test("logs reads only NEON_CLAUDE_ROUTING_LOG, never ~/.neon", async () => {
		writeSession(root);
		const home = mkdtempSync(join(tmpdir(), "neon-sr-home-"));
		mkdirSync(join(home, ".neon"));
		writeFileSync(
			join(home, ".neon", "claude-routing.jsonl"),
			`${JSON.stringify(ROUTED_1)}\n`,
		);
		const result = await run("smart-router.mjs", ["logs"], "", {
			HOME: home,
			NEON_CLAUDE_ROUTING_LOG: undefined,
		});
		expect(result.stdout).toContain(
			"No routed subagents recorded this session yet.",
		);
	});

	test("modelKey strips the gateway's system.ai. echo but keeps a databricks- prefix", () => {
		const lib = pathToFileURL(join(root, "scripts/lib.mjs")).href;
		const keys = execFileSync(process.execPath, [
			"--input-type=module",
			"-e",
			`import { modelKey } from ${JSON.stringify(lib)};
console.log(JSON.stringify(["system.ai.claude-sonnet-5-5", "databricks-claude-x", "a/b.c[1m]"].map(modelKey)));`,
		]).toString();
		expect(JSON.parse(keys)).toEqual([
			"claude-sonnet-5-5",
			"databricks-claude-x",
			"b-c",
		]);
	});

	test.for([
		["scripts/lib.mjs"],
		["scripts/smart-router.mjs"],
		["scripts/statusline.mjs"],
		["hooks/route.mjs"],
		["hooks/orchestrator.mjs"],
	])("%s names the upstream once, in its header, and no other repo's lines", ([
		file,
	]) => {
		const text = readFileSync(join(root, file), "utf8");
		expect(
			text.split("databricks/unity-gateway").length,
		).toBeLessThanOrEqual(2);
		if (text.includes("databricks/unity-gateway")) {
			expect(text.indexOf("databricks/unity-gateway")).toBeLessThan(100);
		}
		expect(text).not.toMatch(/\bug\b|\bUG\b/);
		expect(text).not.toMatch(/\.(py|ts|go):\d/);
		expect(text).not.toMatch(/\.py\b/);
	});

	test.for([
		["router_scripts.ts"],
		["route_hook.ts"],
		["routing.ts"],
		["plugin.ts"],
	])("%s says databricks/unity-gateway, not ug", ([file]) => {
		const text = readFileSync(
			new URL(`./${file}`, import.meta.url),
			"utf8",
		);
		expect(text).not.toMatch(/\bug\b|\bug's\b/);
		expect(text).not.toMatch(/\.(py|ts|go):\d/);
	});

	test("the skill says Actual leaves out background calls", () => {
		const skill = readFileSync(
			join(root, "skills/smart-router/SKILL.md"),
			"utf8",
		);
		expect(skill).toContain(
			"Actual leaves out Claude Code's background calls (the auto-mode classifier, session titles and summaries)",
		);
	});
});
