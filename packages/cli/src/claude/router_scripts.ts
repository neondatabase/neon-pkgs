import { MODEL_KEY_SOURCE, ROUTED_AGENT_PREFIX } from "./script_shared.js";

/**
 * The `/smart-router` command and the status line of `neon claude --smart-routing`, shipped
 * as strings like the routing hook (see route_hook.ts), so they reach `dist` and the binary
 * with the code that writes them. Plain Node ESM, built-ins only.
 *
 * Adapted from databricks/unity-gateway, Copyright (2026) Databricks, Inc., licensed under
 * the Apache License, Version 2.0 (http://www.apache.org/licenses/LICENSE-2.0). The text of
 * `/smart-router` follows the upstream's skill-relay text path: its CLI toggle replies, its
 * text usage report and its `smart-router-logs --format table` boxes, each relayed in a
 * fenced text block. The status line follows its Claude status line.
 * Modified for Neon: data sources, names, and the router's Est. cost in the logs detail.
 *
 * The UX:
 * - `/smart-router on|off|logs|usage`, its replies, and its usage line;
 * - `logs`: the routing-decision table and the one-decision view, with the router's
 *   `Est. cost: … USD` estimates;
 * - `usage`: actual and baseline estimated costs, Est. saved, the request log and the
 *   per-model token breakdown. A routed subagent's baseline is the lead model it ran under;
 *   the lead's own work and unrouted subagents cost the same in both totals. A response
 *   that uses a token class with no price hides the estimate rather than undercounting it.
 * - the status line: `neon smart router  ON  — routing subagents`, running subagents, and
 *   the `savings: $x.xx` segment, or `OFF — Reenable with '/smart-router on'`.
 *
 * Neon's data sources: prices from the gateway's model listing, captured at launch in
 * `pricing.json`; token usage from Claude Code's session transcripts; the decisions from the
 * routing hook's JSONL log. Every figure is an estimate. Nothing prints a prompt or a token.
 *
 * The sources are template literals, so they must not contain a backtick or a dollar sign
 * followed by a brace, except for the shared pieces templated in.
 */

/** The header of every generated script: each carries text adapted from the upstream. */
export const SCRIPT_ATTRIBUTION = [
	"// Adapted from databricks/unity-gateway, Copyright (2026) Databricks, Inc., licensed under",
	"// the Apache License, Version 2.0 (http://www.apache.org/licenses/LICENSE-2.0).",
	"// Modified for Neon: data sources, names, and wording.",
	"",
].join("\n");

/** `scripts/lib.mjs`: state, session, transcripts, pricing and formatting. */
export const ROUTER_LIB_SOURCE =
	SCRIPT_ATTRIBUTION +
	String.raw`// Written by neon claude --smart-routing. Shared by /smart-router and the status line.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const root = join(dirname(fileURLToPath(import.meta.url)), "..");

const TABLE_MAX_ROWS = 20;
const BOX_WIDTH = 73;
const ID_PREFIX_CHARS = 8;
const MIN_ID_PREFIX_CHARS = 4;
const DETAIL_LABEL_WIDTH = 17;
const PROMPT_PLACEHOLDER = "(prompt not recorded)";
const ROUTED_AGENT_MARKER = /(^|:)${ROUTED_AGENT_PREFIX}/;
const PICO = 1000000000000n;

export const isObject = (value) =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const readJson = (path) => {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
};

export const writePrivateJson = (name, value) => {
  const file = join(root, name);
  const temp = file + "." + process.pid + ".tmp";
  writeFileSync(temp, JSON.stringify(value) + "\n", { mode: 0o600 });
  renameSync(temp, file);
};

/** On unless /smart-router off wrote {"enabled":false}; the routing hook reads it the same way. */
export const routingEnabled = () => {
  const state = readJson(join(root, "state.json"));
  return !(isObject(state) && state.enabled === false);
};

export const setRoutingEnabled = (enabled) => writePrivateJson("state.json", { enabled });

/** The session the SessionStart hook last saw: /clear and resume start a new one. */
export const currentSession = () => {
  const session = readJson(join(root, "session.json"));
  return isObject(session) && typeof session.session_id === "string" && session.session_id
    ? {
        sessionId: session.session_id,
        transcriptPath: typeof session.transcript_path === "string" ? session.transcript_path : null,
      }
    : undefined;
};

const menuOptions = () => {
  const menu = readJson(join(root, "menu.json"));
  return isObject(menu) && Array.isArray(menu.options) ? menu.options.filter(isObject) : [];
};

const prices = () => {
  const pricing = readJson(join(root, "pricing.json"));
  return isObject(pricing) && isObject(pricing.models) ? pricing.models : {};
};

/** A model id as the price list spells it. */
export ${MODEL_KEY_SOURCE}

const clean = (text) => String(text).replace(/[\u0000-\u001f\u007f-\u009f]/g, "�");

export const age = (seconds, now = Date.now() / 1000) => {
  if (!Number.isFinite(seconds)) return "?";
  const elapsed = Math.max(0, Math.floor(now - seconds));
  if (elapsed < 60) return "just now";
  if (elapsed < 3600) return Math.floor(elapsed / 60) + "m ago";
  if (elapsed < 86400) return Math.floor(elapsed / 3600) + "h ago";
  return Math.floor(elapsed / 86400) + "d ago";
};

// ---- Transcripts ----

const readEntries = (path) => {
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  const entries = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      if (isObject(entry)) entries.push(entry);
    } catch {
      // A partial last line, or not JSON.
    }
  }
  return entries;
};

const count = (value) => (Number.isInteger(value) && value > 0 ? value : 0);

/** Completed model responses, one per message id (the last line has the final usage). */
const responsesOf = (entries, sidechain) => {
  const byId = new Map();
  for (const entry of entries) {
    const message = entry.message;
    if (entry.type !== "assistant" || !isObject(message) || !isObject(message.usage)) continue;
    if ((entry.isSidechain === true) !== sidechain) continue;
    if (typeof message.model !== "string" || !message.model || message.model.startsWith("<")) continue;
    const at = Date.parse(entry.timestamp) / 1000;
    const usage = message.usage;
    byId.set(typeof message.id === "string" ? message.id : byId.size + ":" + at, {
      at: Number.isFinite(at) ? at : null,
      served: modelKey(message.model),
      tokens: {
        input: count(usage.input_tokens),
        output: count(usage.output_tokens),
        cache_read: count(usage.cache_read_input_tokens),
        cache_write: count(usage.cache_creation_input_tokens),
      },
    });
  }
  return [...byId.values()];
};

const textOf = (content) =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((block) => (isObject(block) && typeof block.text === "string" ? block.text : "")).join("\n")
      : "";

/**
 * Agent spawns still waiting for a result, plus background ones with no completion notice.
 * Claude Code can write a notice before the launch result, so file order is not relied on.
 */
const runningSubagents = (entries) => {
  const spawns = new Set();
  const results = new Map();
  const finished = new Set();
  for (const entry of entries) {
    if (entry.isSidechain === true) continue;
    const content = isObject(entry.message) ? entry.message.content : entry.content;
    for (const match of textOf(content).matchAll(/<task-notification>[\s\S]*?<task-id>([^<]+)<\/task-id>/g)) {
      finished.add(match[1].trim());
    }
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (!isObject(block)) continue;
      if (entry.type === "assistant" && block.type === "tool_use" && (block.name === "Agent" || block.name === "Task") && typeof block.id === "string") {
        spawns.add(block.id);
      }
      if (entry.type === "user" && block.type === "tool_result" && typeof block.tool_use_id === "string") {
        results.set(block.tool_use_id, entry.toolUseResult);
      }
    }
  }
  let running = 0;
  for (const id of spawns) {
    if (!results.has(id)) {
      running++;
      continue;
    }
    const result = results.get(id);
    if (isObject(result) && result.status === "async_launched" && typeof result.agentId === "string" && !finished.has(result.agentId)) {
      running++;
    }
  }
  return running;
};

const subagentDir = (transcriptPath) =>
  join(dirname(transcriptPath), basename(transcriptPath, ".jsonl"), "subagents");

const subagentFiles = (transcriptPath) => {
  try {
    return readdirSync(subagentDir(transcriptPath))
      .filter((name) => /^agent-.+\.jsonl$/.test(name))
      .sort();
  } catch {
    return [];
  }
};

/** Changes whenever a transcript the summary reads does: the status line's cache key. */
export const transcriptSignature = (transcriptPath) => {
  const dir = subagentDir(transcriptPath);
  const files = [transcriptPath];
  for (const name of subagentFiles(transcriptPath)) {
    files.push(join(dir, name), join(dir, name.replace(/\.jsonl$/, ".meta.json")));
  }
  return files
    .map((file) => {
      try {
        const stat = statSync(file);
        return file + ":" + stat.size + ":" + stat.mtimeMs;
      } catch {
        return file + ":-";
      }
    })
    .join("|");
};

// ---- Prices (integer picodollars, so the totals add up exactly) ----

const RATE_FIELDS = [
  ["input", "prompt"],
  ["output", "completion"],
  ["cache_read", "input_cache_read"],
  ["cache_write", "input_cache_write"],
];

const rate = (raw) => {
  if (typeof raw === "string" ? !raw.trim() : typeof raw !== "number") return null;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? BigInt(Math.round(value * 1e12)) : null;
};

/** A response's cost, or null when it used a token class without a price. */
const tokenCost = (pricing, tokens) => {
  if (!isObject(pricing)) return null;
  const promptTokens = tokens.input + tokens.cache_read + tokens.cache_write;
  // The gateway lists higher prices for long prompts as overrides.
  let effective = pricing;
  let threshold = -1;
  for (const override of Array.isArray(pricing.overrides) ? pricing.overrides : []) {
    const min = isObject(override) ? override.min_prompt_tokens : undefined;
    if (typeof min === "number" && min <= promptTokens && min > threshold) {
      threshold = min;
      effective = { ...pricing, ...override };
    }
  }
  let total = 0n;
  for (const [kind, field] of RATE_FIELDS) {
    if (tokens[kind] <= 0) continue;
    const price = rate(effective[field]);
    if (price === null) return null;
    total += BigInt(tokens[kind]) * price;
  }
  return total;
};

const abs = (value) => (value < 0n ? -value : value);

/** A picodollar amount with the given decimals, rounded half up. */
const fixed = (pico, digits, grouped = false) => {
  const unit = 10n ** BigInt(12 - digits);
  const units = (abs(pico) + unit / 2n) / unit;
  let whole = (units / 10n ** BigInt(digits)).toString();
  if (grouped) whole = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const fraction = (units % 10n ** BigInt(digits)).toString().padStart(digits, "0");
  return whole + (digits ? "." + fraction : "");
};

/** The upstream report's cost format: six decimals under a cent, else four; grouped thousands. */
const reportCost = (pico) => {
  const magnitude = abs(pico);
  const sign = pico < 0n ? "-" : "";
  if (magnitude > 0n && magnitude < PICO / 1000000n) return sign + "<$0.000001";
  return sign + "$" + fixed(magnitude, magnitude > 0n && magnitude < PICO / 100n ? 6 : 4, true);
};

/** The upstream's savings segment: a saving, or an honest cost increase. */
export const savingsSegment = (saved, baseline) => {
  const magnitude = abs(saved);
  const percent = (magnitude * 100n * 2n + baseline) / (baseline * 2n);
  return {
    saved: saved >= 0n,
    amount: magnitude > 0n && magnitude < PICO / 100n ? "<$0.01" : "$" + fixed(magnitude, 2, true),
    percent: percent + "%",
  };
};

/**
 * The session's priced usage: every completed response of the lead and its subagents.
 * status is "ok", "empty" (nothing to price yet) or "unavailable".
 */
export const summarize = (transcriptPath) => {
  const main = readEntries(transcriptPath);
  const running = runningSubagents(main);
  const mainResponses = responsesOf(main, false).map((response) => ({ ...response, routed: false }));
  const options = menuOptions();
  const children = [];
  const dir = subagentDir(transcriptPath);
  for (const name of subagentFiles(transcriptPath)) {
    const meta = readJson(join(dir, name.replace(/\.jsonl$/, ".meta.json")));
    const type = isObject(meta) ? meta.agentType : undefined;
    const option = options.find((candidate) => candidate.agent === type && typeof candidate.model === "string");
    for (const response of responsesOf(readEntries(join(dir, name)), true)) {
      // A routed subagent is priced as the model it asked for; the gateway's id can drift.
      children.push({ ...response, served: option ? option.model : response.served, routed: Boolean(option) });
    }
  }
  const leadModels = mainResponses
    .filter((response) => response.at !== null)
    .sort((a, b) => a.at - b.at);
  const launchModel = process.env.ANTHROPIC_MODEL ? modelKey(process.env.ANTHROPIC_MODEL) : null;
  /** The lead's model when a routed response ran: what it would have run on. */
  const baselineAt = (at) => {
    let model = leadModels[0]?.served ?? launchModel;
    for (const response of leadModels) {
      if (at === null || response.at > at) break;
      model = response.served;
    }
    return model;
  };
  const responses = [...mainResponses, ...children].sort(
    (a, b) => (a.at ?? Number.POSITIVE_INFINITY) - (b.at ?? Number.POSITIVE_INFINITY),
  );
  if (responses.length === 0) return { status: "empty", running };

  const pricing = prices();
  const models = new Map();
  const requests = [];
  let actual = 0n;
  let baseline = 0n;
  let rerouted = false;
  for (const response of responses) {
    const baselineModel = response.routed ? baselineAt(response.at) : response.served;
    if (!baselineModel) return { status: "unavailable", running };
    const cost = tokenCost(pricing[response.served], response.tokens);
    const wouldCost = baselineModel === response.served
      ? cost
      : tokenCost(pricing[baselineModel], response.tokens);
    if (cost === null || wouldCost === null) return { status: "unavailable", running };
    actual += cost;
    baseline += wouldCost;
    rerouted ||= baselineModel !== response.served;
    requests.push({ at: response.at, model: response.served, baseline_model: baselineModel, actual: cost, baseline: wouldCost });
    const row = models.get(response.served) ?? { cost: 0n, tokens: { input: 0, output: 0, cache_read: 0, cache_write: 0 } };
    row.cost += cost;
    for (const kind of Object.keys(row.tokens)) row.tokens[kind] += response.tokens[kind];
    models.set(response.served, row);
  }
  return { status: "ok", running, actual, baseline, rerouted, requests, models };
};

// ---- /smart-router usage: the upstream's text usage report ----

export const USAGE_UNAVAILABLE =
  "A Smart Routing usage estimate is not available yet. " +
  "It requires savings enabled in a fresh session, complete usage and current endpoint prices.";

const REQUEST_HISTORY_LIMIT = 200;

/** A rich Table with box=None, padding (0, 1), collapse_padding and no edge, at width 80. */
const textTable = (headers, rows) => {
  const widths = headers.map((header, i) => Math.max(header.length, ...rows.map((row) => row[i].length)));
  return [headers, ...rows].map((row) => " " + row.map((cell, i) => cell.padEnd(widths[i])).join(" ") + " ");
};

export const usageReport = (summary) => {
  const lines = ["Smart Routing usage", "Completed turns; current command excluded."];
  if (summary.status === "empty") {
    lines.push("No completed requests yet. Run a task to see costs and savings.");
    return lines.join("\n");
  }
  const segment = savingsSegment(summary.baseline - summary.actual, summary.baseline);
  lines.push("Actual estimated cost:   " + reportCost(summary.actual));
  lines.push("Baseline estimated cost: " + reportCost(summary.baseline));
  lines.push("Est. " + (segment.saved ? "saved" : "extra cost") + ": " + segment.amount + " (" + segment.percent + ")");
  lines.push("", "Requests (newest last)");
  const shown = summary.requests.slice(-REQUEST_HISTORY_LIMIT);
  const now = Date.now() / 1000;
  lines.push(
    ...textTable(
      ["When", "Model", "Baseline", "Would cost", "Actual", "Saved"],
      shown.map((row) => [
        age(row.at, now),
        clean(row.model),
        clean(row.baseline_model),
        reportCost(row.baseline),
        reportCost(row.actual),
        reportCost(row.baseline - row.actual),
      ]),
    ),
  );
  if (shown.length < summary.requests.length) {
    lines.push("Older or unavailable requests are omitted; totals include retained usage.");
  }
  lines.push("", "Usage by model");
  for (const [model, row] of summary.models) {
    const n = (value) => value.toLocaleString("en-US");
    lines.push(clean(model) + " (" + reportCost(row.cost) + ")");
    lines.push("  " + n(row.tokens.input) + " input, " + n(row.tokens.output) + " output, " + n(row.tokens.cache_read) + " cache read, " + n(row.tokens.cache_write) + " cache write");
  }
  return lines.join("\n");
};

// ---- /smart-router logs: the upstream's --format table rendering ----

/** The session's routed decisions, oldest first. A decision's id hashes its log line. */
export const sessionDecisions = (sessionId) => {
  // neon claude sets the log's path for the session; without it there is no log to read.
  const file = process.env.NEON_CLAUDE_ROUTING_LOG;
  if (!file) return [];
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const decisions = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isObject(record) || record.session_id !== sessionId || record.outcome !== "routed" || typeof record.picked !== "string") continue;
    decisions.push({ id: createHash("sha256").update(line).digest("hex"), record });
  }
  return decisions;
};

const truncate = (text, width) => (text.length <= width ? text : text.slice(0, width - 1) + "…");

const drawBox = (lines) => {
  const border = "─".repeat(BOX_WIDTH + 2);
  return ["┌" + border + "┐", ...lines.map((line) => "│ " + line.padEnd(BOX_WIDTH) + " │"), "└" + border + "┘"].join("\n");
};

const at = (record) => Date.parse(record.ts) / 1000;
const routingMs = (record) => (Number.isFinite(record.latency_ms) ? record.latency_ms : 0);

export const logsTable = (decisions) => {
  if (decisions.length === 0) return drawBox(["No routed subagents recorded this session yet."]);
  const shown = decisions.slice(-TABLE_MAX_ROWS);
  const now = Date.now() / 1000;
  const headers = ["ID", "WHEN", "TASK", "MODEL", "ROUTING"];
  const rows = shown.map(({ id, record }) => [
    id.slice(0, ID_PREFIX_CHARS),
    age(at(record), now),
    PROMPT_PLACEHOLDER,
    clean(record.picked),
    Math.round(routingMs(record)) + " ms",
  ]);
  const widths = headers.map((header, i) => Math.max(header.length, ...rows.map((row) => row[i].length)));
  // Fit the box: the task column shrinks first, then the model.
  let overflow = widths.reduce((sum, width) => sum + width, 0) + 2 * (widths.length - 1) - BOX_WIDTH;
  widths[2] = Math.max(12, widths[2] - Math.max(overflow, 0));
  overflow = widths.reduce((sum, width) => sum + width, 0) + 2 * (widths.length - 1) - BOX_WIDTH;
  widths[3] = Math.max(headers[3].length, widths[3] - Math.max(overflow, 0));
  const lines = [headers, ...rows].map((row) =>
    row.map((cell, i) => truncate(cell, widths[i]).padEnd(widths[i])).join("  "),
  );
  return [
    decisions.length + " routed subagents this session (showing last " + shown.length + ")",
    "",
    drawBox(lines),
    "Show one: /smart-router logs --id <ID>",
  ].join("\n");
};

/** The upstream skill checks an id before running anything, and otherwise asks for one from the table. */
export const ID_PATTERN = /^[0-9a-f]{4,32}$/;
export const ID_HINT =
  "Ask for an ID from the table: an ID is 4 to 32 hex characters (0-9a-f). See /smart-router logs";

/** An exact id, or a unique prefix of at least four characters. */
export const findDecision = (decisions, query) => {
  const exact = decisions.find((decision) => decision.id === query);
  if (exact) return exact;
  if (query.length < MIN_ID_PREFIX_CHARS) throw new Error("decision id must be at least " + MIN_ID_PREFIX_CHARS + " characters");
  const matches = decisions.filter((decision) => decision.id.startsWith(query));
  if (matches.length === 0) throw new Error("decision not found");
  if (matches.length > 1) throw new Error("decision id prefix '" + query + "' is ambiguous; use more characters");
  return matches[0];
};

/**
 * A labelled value wrapped to the box, like Python's textwrap with break_long_words: a word
 * longer than a whole line fills the rest of the current line and carries on below.
 */
const wrap = (label, value) => {
  const indent = " ".repeat(DETAIL_LABEL_WIDTH);
  const lines = [];
  let line = label.padEnd(DETAIL_LABEL_WIDTH);
  let empty = true;
  const newLine = () => {
    lines.push(line);
    line = indent;
    empty = true;
  };
  for (let word of value.split(/\s+/).filter(Boolean)) {
    if (!empty && line.length + 1 + word.length > BOX_WIDTH) {
      if (word.length <= BOX_WIDTH - DETAIL_LABEL_WIDTH) newLine();
    }
    while (word) {
      const room = BOX_WIDTH - line.length - (empty ? 0 : 1);
      if (room <= 0) {
        newLine();
        continue;
      }
      line += (empty ? "" : " ") + word.slice(0, room);
      word = word.slice(room);
      empty = false;
      if (word) newLine();
    }
  }
  lines.push(line.trimEnd());
  return lines;
};

const estimatedCostText = (value) => {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  const amount = value > 0 && value < 1e-6 ? "<0.000001" : value.toFixed(6).replace(/\.?0+$/, "");
  return "Est. cost: " + amount + " USD";
};

export const decisionDetail = ({ id, record }) => {
  const subagent = typeof record.subagent_type_in === "string" && record.subagent_type_in && !ROUTED_AGENT_MARKER.test(record.subagent_type_in)
    ? record.subagent_type_in
    : undefined;
  const rationale = typeof record.rationale === "string" && record.rationale.trim()
    ? record.rationale
    : "No rationale returned.";
  const fields = [["Prompt preview:", PROMPT_PLACEHOLDER]];
  if (subagent) fields.push(["Agent type:", clean(subagent)]);
  fields.push(
    ["Selected:", clean(record.picked)],
    ["Routing time:", (routingMs(record) / 1000).toFixed(1) + "s"],
    ["Rationale:", clean(rationale)],
  );
  const lines = [
    "Routing decision " + id.slice(0, ID_PREFIX_CHARS) + " · " + age(at(record)),
    "",
    ...fields.flatMap(([label, value]) => wrap(label, value)),
  ];
  const offered = Array.isArray(record.offered) ? record.offered.filter((model) => typeof model === "string") : [];
  if (offered.length) {
    lines.push("", "Candidates");
    for (const model of offered) {
      const selected = model === record.picked;
      const cost = estimatedCostText(
        selected ? record.est_cost_picked_usd : model === record.parent_model ? record.est_cost_parent_usd : undefined,
      );
      const line = "  " + (selected ? "●" : "○") + " " + clean(model) + (selected ? "  (selected)" : "") + (cost ? " · " + cost : "");
      lines.push(truncate(line, BOX_WIDTH));
    }
  }
  return drawBox(lines) + "\nBack to the list: /smart-router logs";
};
`;

/** `scripts/smart-router.mjs <args>`: what `/smart-router` runs. Always exits 0. */
export const SMART_ROUTER_SCRIPT_SOURCE =
	SCRIPT_ATTRIBUTION +
	String.raw`// Written by neon claude --smart-routing: /smart-router on|off|logs|usage.
import {
  currentSession,
  decisionDetail,
  findDecision,
  ID_HINT,
  ID_PATTERN,
  logsTable,
  routingEnabled,
  sessionDecisions,
  setRoutingEnabled,
  summarize,
  USAGE_UNAVAILABLE,
  usageReport,
} from "./lib.mjs";

const USAGE = "Usage: /smart-router on|off|logs|usage";
// The upstream CLI prints its toggle replies with a leading success mark.
const SUCCESS = "✔ ";

const toggle = (enabled) => {
  const state = enabled ? "on" : "off";
  if (routingEnabled() === enabled) return SUCCESS + "Smart Router is already " + state + " for this session";
  try {
    setRoutingEnabled(enabled);
  } catch {
    return "Could not update Smart Router. Check the launch directory's permissions; retry or restart neon claude.";
  }
  return SUCCESS + "Smart Router is " + state + " for this session";
};

const logs = (args) => {
  const session = currentSession();
  const decisions = session ? sessionDecisions(session.sessionId) : [];
  if (args.length === 0) return logsTable(decisions);
  if (args.length !== 2 || args[0] !== "--id") return USAGE;
  const query = args[1];
  if (!ID_PATTERN.test(query)) return ID_HINT;
  // Lookup failures read like the upstream's smart-router-logs in text mode: "error: <message>".
  try {
    return decisionDetail(findDecision(decisions, query));
  } catch (err) {
    return "error: " + (err instanceof Error ? err.message : "decision not found");
  }
};

const usage = () => {
  const session = currentSession();
  if (!routingEnabled() || !session || !session.transcriptPath) return USAGE_UNAVAILABLE;
  const summary = summarize(session.transcriptPath);
  // Like the upstream, no estimate without a positive baseline to compare against.
  if (summary.status === "unavailable" || (summary.status === "ok" && summary.baseline <= 0n)) return USAGE_UNAVAILABLE;
  return usageReport(summary);
};

/**
 * The skill passes the typed text on stdin, through a quoted heredoc, so the shell expands
 * nothing in it; arguments on the command line work too. Either is split on whitespace.
 */
const typedText = async () => {
  if (process.argv.length > 2) return process.argv.slice(2).join(" ");
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
};

const run = (typed) => {
  const args = typed.trim().split(/\s+/).filter(Boolean);
  const action = (args[0] ?? "").toLowerCase();
  if ((action === "on" || action === "off") && args.length === 1) return toggle(action === "on");
  if (action === "logs") return logs(args.slice(1));
  if (action === "usage" && args.length === 1) return usage();
  return USAGE;
};

let text;
try {
  text = run(await typedText());
} catch {
  text = USAGE_UNAVAILABLE;
}
process.stdout.write(text + "\n", () => process.exit(0));
`;

/** `scripts/statusline.mjs`: the `statusLine` command. One line, always exits 0. */
export const STATUSLINE_SOURCE =
	SCRIPT_ATTRIBUTION +
	`// Written by neon claude --smart-routing: the Neon smart router status line.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  isObject,
  root,
  routingEnabled,
  savingsSegment,
  summarize,
  transcriptSignature,
  writePrivateJson,
} from "./lib.mjs";

const ESC = String.fromCharCode(27) + "[";
const style = (codes, text) => ESC + codes + "m" + text + ESC + "0m";
const CACHE = "statusline-cache.json";

const readStdin = async () => {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
};

/** The running count and the savings segment, cached until a transcript changes. */
const sessionFigures = (transcriptPath) => {
  const signature = transcriptSignature(transcriptPath);
  try {
    const cached = JSON.parse(readFileSync(join(root, CACHE), "utf8"));
    if (isObject(cached) && cached.signature === signature && isObject(cached.figures)) return cached.figures;
  } catch {
    // No cache yet.
  }
  const summary = summarize(transcriptPath);
  const figures = { running: summary.running, segment: null };
  if (summary.status === "ok" && summary.rerouted && summary.baseline > 0n) {
    figures.segment = savingsSegment(summary.baseline - summary.actual, summary.baseline);
  }
  try {
    writePrivateJson(CACHE, { signature, figures });
  } catch {
    // The next refresh recomputes.
  }
  return figures;
};

const render = async () => {
  const enabled = routingEnabled();
  const banner = style("1", "neon smart router");
  if (!enabled) {
    return banner + " " + style("1;30;100", " OFF ") + " " + style("2", "— Reenable with '/smart-router on'");
  }
  let line = banner + " " + style("1;30;42", " ON ") + " " + style("2;3", "— routing subagents");
  let payload;
  try {
    payload = JSON.parse(await readStdin());
  } catch {
    return line;
  }
  if (!isObject(payload) || typeof payload.session_id !== "string" || typeof payload.transcript_path !== "string" || !payload.transcript_path) {
    return line;
  }
  try {
    const figures = sessionFigures(payload.transcript_path);
    if (figures.running > 0) {
      line += " · " + figures.running + " subagent" + (figures.running === 1 ? "" : "s") + " running";
    }
    if (figures.segment) {
      const { saved, amount } = figures.segment;
      line += " " + style(saved ? "1;30;42" : "1;30;43", " " + (saved ? "savings" : "extra cost") + ": " + amount + " ");
    }
  } catch {
    // The state alone is still worth showing.
  }
  return line;
};

const finish = (line) => process.stdout.write(line, () => process.exit(0));
render().then(finish, () => finish("neon smart router"));
`;

/** Quotes a path for the shell only when it needs it, so Bash permission rules match it as is. */
export const shellPath = (path: string): string =>
	/^[\w./-]+$/.test(path) ? path : JSON.stringify(path);

/**
 * The `smart-router` skill: `/smart-router` (from `--add-dir`) and
 * `/neon-smart-routing:smart-router` (from the plugin). Its shell block hands the typed
 * arguments to the launch's script on stdin, in a quoted heredoc whose delimiter is drawn per
 * launch, so the shell expands nothing in them and no typed line can end the heredoc early.
 * The model only relays the output. Users invoke it; the model does not.
 */
export const smartRouterSkill = (
	scriptPath: string,
	node: string,
	delimiter: string,
): string => {
	const command = `${shellPath(node)} ${shellPath(scriptPath)}`;
	return `---
name: smart-router
description: Turn Neon smart routing of subagents on or off for this session, list this session's routing decisions, or show estimated spending and savings. Usage /smart-router on|off|logs|usage.
argument-hint: on|off|logs|usage
allowed-tools: Bash(${command}:*)
disable-model-invocation: true
---

<!--
Adapted from databricks/unity-gateway (skills/smart-router/SKILL.md),
Copyright (2026) Databricks, Inc., licensed under the Apache License, Version 2.0
(http://www.apache.org/licenses/LICENSE-2.0).
Modified for Neon: a launch-scoped script runs the command, and the wording.
-->

# Smart Router

\`\`\`!
${command} <<'${delimiter}'
$ARGUMENTS
${delimiter}
\`\`\`

Relay the output above and stop. For \`usage\`, reply with ONLY a fenced \`text\` code block
containing the report exactly, with no text before or after it. Preserve every row and
amount; do not recalculate, summarize, or run other tools.

For \`logs\`, reply with ONLY a fenced code block (\`\`\`text) containing its stdout exactly,
with no text before or after it. Without the fence, Claude Code reflows the text and loses the
alignment. Do not reformat, summarize, or drop rows. For \`logs --id <ID>\`, reply the same
way, like the overview. If the output asks for an ID from the table, ask the user for an ID
from the table and stop.

Otherwise return the result briefly, then stop. Keep replies in ordinary product language; do
not show file paths or internal names unless the user asks about the implementation.

The usage figures are estimates: this session's token counts from its transcript, priced
with the gateway's list prices. A routed subagent's baseline is the lead model it ran under.
Actual leaves out Claude Code's background calls (the auto-mode classifier, session titles and summaries),
which the transcript does not record.

This affects subsequent subagent model selection in the current session, not the lead model.
When the output says Smart Router is off, earlier neon-orchestrator instructions are
superseded: do not start new automatic delegation. Continue in the lead unless the user
explicitly requests a subagent; honor that request with normal model selection. Existing
subagents can finish. When it says Smart Router is on, apply the neon-orchestrator workflow
to further work.
`;
};
