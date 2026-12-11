import { MODEL_KEY_SOURCE, ROUTED_AGENT_PREFIX } from "./script_shared.js";

/**
 * The scripts the smart-routing plugin runs as Claude Code hooks, shipped as strings so they
 * reach `dist` and the standalone binary with the code that writes them. Each is a
 * self-contained Node ESM file: built-ins and global `fetch` only, since it runs under the
 * launch's Node with no access to the CLI's dependencies.
 *
 * Both fail open. A hook that prints nothing and exits 0 leaves Claude Code doing what it
 * would have done without the plugin.
 *
 * The sources are template literals, so they must not contain a backtick or a dollar sign
 * followed by a brace, except for the shared pieces templated in.
 */

/**
 * PreToolUse on Agent|Task: picks a model for a general-purpose subagent with the gateway's
 * `routes:select`, and points the spawn at the plugin agent pinned to that model. A spawn
 * that names its own `model` is left alone: the caller chose it.
 *
 * `updatedInput` is returned without a `permissionDecision`, so the user's permission rules
 * still decide whether the spawn runs.
 */
export const ROUTE_HOOK_SOURCE = String.raw`// Written by neon claude --smart-routing. Routes general-purpose subagents through
// Neon AI Gateway routes:select. Fails open: on any error it prints nothing and exits 0.
import { createHash } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROUTED_AGENT_MARKER = ${JSON.stringify(ROUTED_AGENT_PREFIX)};
const DEFAULT_TIMEOUT_MS = 20000;
const RATIONALE_CHARS = 200;
const TRANSCRIPT_TAIL_BYTES = 256 * 1024;
const pluginRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

class RouteError extends Error {
  constructor(kind) {
    super(kind);
    this.kind = kind;
  }
}

const isObject = (value) =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const readStdin = async () => {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
};

/**
 * One JSONL line per decision, in NEON_CLAUDE_ROUTING_LOG (neon claude sets it). It never
 * holds the prompt or the token.
 */
const writeRecord = (record) => {
  try {
    const file = process.env.NEON_CLAUDE_ROUTING_LOG;
    if (!file) return;
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    appendFileSync(file, JSON.stringify(record) + "\n", { mode: 0o600 });
  } catch {
    // Logging is best effort; it never changes the decision.
  }
};

/** /smart-router off writes {"enabled":false}. Anything else, or no file, means on. */
const routingEnabled = () => {
  try {
    const state = JSON.parse(readFileSync(join(pluginRoot, "state.json"), "utf8"));
    return !(isObject(state) && state.enabled === false);
  } catch {
    return true;
  }
};

${MODEL_KEY_SOURCE}

/** The lead's latest model in the transcript tail, else the launch model. */
const parentModel = (transcriptPath) => {
  try {
    if (typeof transcriptPath === "string" && transcriptPath) {
      const fd = openSync(transcriptPath, "r");
      let text;
      try {
        const size = fstatSync(fd).size;
        const length = Math.min(size, TRANSCRIPT_TAIL_BYTES);
        const buffer = Buffer.alloc(length);
        readSync(fd, buffer, 0, length, size - length);
        text = buffer.toString("utf8");
      } finally {
        closeSync(fd);
      }
      const lines = text.split("\n");
      for (let i = lines.length - 1; i >= 0; i--) {
        let entry;
        try {
          entry = JSON.parse(lines[i]);
        } catch {
          continue;
        }
        const model = isObject(entry) && isObject(entry.message) ? entry.message.model : undefined;
        if (
          entry.type === "assistant" &&
          entry.isSidechain !== true &&
          typeof model === "string" &&
          model &&
          !model.startsWith("<")
        ) {
          return modelKey(model);
        }
      }
    }
  } catch {
    // Fall through to the launch model.
  }
  const launch = process.env.ANTHROPIC_MODEL;
  return launch ? modelKey(launch) : null;
};

/** The router's estimated_cost_usd for a model, from params.routing_explanation. */
const estimatedCost = (explanation, model) => {
  if (!model || !isObject(explanation) || !Array.isArray(explanation.models)) return null;
  const entry = explanation.models.find((candidate) => isObject(candidate) && candidate.id === model);
  const cost = isObject(entry) ? entry.estimated_cost_usd : undefined;
  return typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? cost : null;
};

const parseExplanation = (selection) => {
  let value = isObject(selection) && isObject(selection.params)
    ? selection.params.routing_explanation
    : undefined;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  return isObject(value) ? value : undefined;
};

const timeoutMs = () => {
  const value = Number(process.env.NEON_CLAUDE_ROUTE_TIMEOUT_MS);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_TIMEOUT_MS;
};

const select = async ({ base, token, menu, prompt, sessionId }) => {
  const headers = {
    Authorization: "Bearer " + token,
    "Content-Type": "application/json",
    Accept: "application/json",
    "User-Agent": menu.user_agent,
  };
  if (typeof sessionId === "string" && sessionId) {
    headers["x-claude-code-session-id"] = sessionId;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs());
  let response;
  let text;
  try {
    response = await fetch(
      base.replace(/\/+$/, "") + "/ai-gateway/routing/v1/routes:select",
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          route_options: menu.options.map((option) => ({
            model: option.model,
            harness: option.harness,
          })),
          task: { prompt },
          route_selector: { router_name: menu.router_name },
        }),
        signal: controller.signal,
      },
    );
    text = await response.text();
  } catch {
    throw new RouteError(controller.signal.aborted ? "timeout" : "network");
  } finally {
    clearTimeout(timer);
  }
  if (response.status !== 200) throw new RouteError("http_" + response.status);
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new RouteError("invalid_response");
  }
  const selection = isObject(body) && Array.isArray(body.route_selection)
    ? body.route_selection[0]
    : undefined;
  const model = isObject(selection) && isObject(selection.route_option)
    ? selection.route_option.model
    : undefined;
  if (typeof model !== "string") throw new RouteError("invalid_response");
  return {
    model,
    rationale: typeof body.rationale === "string"
      ? body.rationale.slice(0, RATIONALE_CHARS)
      : null,
    explanation: parseExplanation(selection),
  };
};

/** The hook output for a payload, or undefined to leave the spawn alone. */
const decide = async (payload, record) => {
  if (!isObject(payload)) throw new RouteError("bad_input");
  record.session_id = typeof payload.session_id === "string" ? payload.session_id : null;
  const input = payload.tool_input;
  if (!isObject(input)) {
    record.outcome = "skipped:no_tool_input";
    return undefined;
  }
  const type = input.subagent_type;
  record.subagent_type_in = typeof type === "string" ? type : null;
  const prompt = input.prompt;
  if (typeof prompt !== "string" || prompt.trim() === "") {
    record.outcome = "skipped:no_prompt";
    return undefined;
  }
  record.prompt_sha256 = createHash("sha256").update(prompt).digest("hex");
  record.prompt_len = prompt.length;
  if (!routingEnabled()) {
    record.outcome = "skipped:disabled";
    return undefined;
  }
  if (typeof type === "string" && type.includes(ROUTED_AGENT_MARKER)) {
    record.outcome = "skipped:already_routed";
    return undefined;
  }
  // Only the default agent is routed: a named one was chosen for its own model and prompt.
  if (type !== undefined && type !== null && type !== "" && type !== "general-purpose") {
    record.outcome = "skipped:subagent_type";
    return undefined;
  }
  if (typeof input.model === "string" && input.model.trim() !== "") {
    record.outcome = "skipped:explicit_model";
    return undefined;
  }
  const token = process.env.NEON_CLAUDE_GATEWAY_TOKEN;
  const base = process.env.NEON_CLAUDE_GATEWAY_BASE;
  if (!token || !base) {
    record.outcome = "skipped:no_gateway_env";
    return undefined;
  }
  let menu;
  try {
    menu = JSON.parse(readFileSync(join(pluginRoot, "menu.json"), "utf8"));
  } catch {
    throw new RouteError("menu");
  }
  if (!isObject(menu) || !Array.isArray(menu.options)) throw new RouteError("menu");
  record.offered = menu.options.map((option) => option.model);
  record.parent_model = parentModel(payload.transcript_path);
  const started = Date.now();
  try {
    const picked = await select({ base, token, menu, prompt, sessionId: payload.session_id });
    record.rationale = picked.rationale;
    record.est_cost_picked_usd = estimatedCost(picked.explanation, picked.model);
    record.est_cost_parent_usd = estimatedCost(picked.explanation, record.parent_model);
    const option = menu.options.find((candidate) => candidate.model === picked.model);
    if (!option) throw new RouteError("unoffered_pick");
    record.picked = option.model;
    // An empty model would still override the routed agent's own.
    const { model: _model, ...rest } = input;
    record.outcome = "routed";
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        updatedInput: { ...rest, subagent_type: option.agent },
      },
    };
  } finally {
    record.latency_ms = Date.now() - started;
  }
};

const main = async () => {
  const record = {
    ts: new Date().toISOString(),
    session_id: null,
    subagent_type_in: null,
    prompt_sha256: null,
    prompt_len: null,
    offered: null,
    picked: null,
    rationale: null,
    latency_ms: null,
    outcome: "error:internal",
    parent_model: null,
    est_cost_picked_usd: null,
    est_cost_parent_usd: null,
  };
  let output;
  try {
    let payload;
    try {
      payload = JSON.parse(await readStdin());
    } catch {
      throw new RouteError("bad_input");
    }
    output = await decide(payload, record);
  } catch (err) {
    output = undefined;
    record.outcome = "error:" + (err instanceof RouteError ? err.kind : "internal");
  }
  writeRecord(record);
  return output;
};

// A reader that went away (EPIPE) is not worth a crash: the spawn runs unchanged.
process.stdout.on("error", () => process.exit(0));
// Exit only once stdout is flushed: pipes are asynchronous on some platforms.
const finish = (output) => {
  if (output) process.stdout.write(JSON.stringify(output), () => process.exit(0));
  else process.exit(0);
};

main().then(finish, () => finish(undefined));
`;

/**
 * SessionStart: hands the orchestrator skill to the lead model as context, which is how the
 * workflow is turned on for the session (the skill file alone does not activate it).
 */
export const ORCHESTRATOR_HOOK_SOURCE = String.raw`// Written by neon claude --smart-routing. Activates the neon-orchestrator workflow for the
// session, and remembers the session for /smart-router. Fails open: on any error it prints
// nothing and exits 0.
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const SKILL = join(root, "skills", "neon-orchestrator", "SKILL.md");

const isObject = (value) =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const readStdin = async () => {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
};

/** /smart-router reads the session's id and transcript from here. */
const rememberSession = (payload) => {
  if (!isObject(payload) || typeof payload.session_id !== "string") return;
  const file = join(root, "session.json");
  const temp = file + "." + process.pid + ".tmp";
  writeFileSync(
    temp,
    JSON.stringify({
      session_id: payload.session_id,
      transcript_path: typeof payload.transcript_path === "string" ? payload.transcript_path : null,
    }) + "\n",
    { mode: 0o600 },
  );
  renameSync(temp, file);
};

const routingEnabled = () => {
  try {
    const state = JSON.parse(readFileSync(join(root, "state.json"), "utf8"));
    return !(isObject(state) && state.enabled === false);
  } catch {
    return true;
  }
};

const main = async () => {
  try {
    rememberSession(JSON.parse(await readStdin()));
  } catch {
    // Without it, /smart-router logs and usage show nothing; routing still works.
  }
  // While /smart-router off is in effect, a resumed or compacted session gets no workflow.
  if (!routingEnabled()) return undefined;
  const text = readFileSync(SKILL, "utf8");
  const end = text.startsWith("---\n") ? text.indexOf("\n---\n", 4) : -1;
  // The attribution comment is for readers of the file, not for the model.
  const body = (end === -1 ? text : text.slice(end + 5))
    .trimStart()
    .replace(/^<!--[\s\S]*?-->\s*/, "");
  return {
    hookSpecificOutput: {
      hookEventName: "SessionStart",
      additionalContext:
        "Neon smart routing is on for this session. Apply the neon-orchestrator workflow below.\n\n" +
        body,
    },
  };
};

process.stdout.on("error", () => process.exit(0));
const finish = (output) => {
  if (output) process.stdout.write(JSON.stringify(output), () => process.exit(0));
  else process.exit(0);
};

main().then(finish, () => finish(undefined));
`;
