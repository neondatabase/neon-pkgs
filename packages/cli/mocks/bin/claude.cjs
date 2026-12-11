#! /usr/bin/env node

// A Claude Code mock for `neon claude` tests.
// `--version` prints CLAUDE_SHIM_VERSION (default 2.1.325). Any other call prints one JSON
// object to stdout: the argv, the names (never the values) of the env vars the launcher
// sets, whether the gateway token is present, and the --settings file's path, mode and JSON.
// CLAUDE_SHIM_EXIT sets the exit code. CLAUDE_SHIM_KILL_PARENT=SIGTERM signals the launcher
// and waits to be signalled back, to check signal forwarding. With --plugin-dir it also
// prints the plugin's menu.json and file list, and NEON_CLAUDE_GATEWAY_BASE (not a secret)
// as is. With --add-dir it lists that dir's files. CLAUDE_SHIM_SESSION_START=1 runs the
// settings' SessionStart hook commands like Claude Code would (the settings env applied, then
// CLAUDE_SHIM_BASE_URL as ANTHROPIC_BASE_URL, standing in for a managed override) and reports
// their JSON output.
const { execSync } = require("node:child_process");
const { readdirSync, readFileSync, statSync } = require("node:fs");
const { join } = require("node:path");

/** Every file under dir, as sorted relative paths. */
const listFiles = (dir) =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) =>
      join(entry.parentPath ?? entry.path, entry.name).slice(dir.length + 1),
    )
    .sort();

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args[0] === "--version") {
    process.stdout.write(
      `${process.env.CLAUDE_SHIM_VERSION ?? "2.1.325"} (Claude Code)\n`,
    );
    process.exit(0);
  }
  const at = args.indexOf("--settings");
  const settingsPath = at === -1 ? null : args[at + 1];
  const pluginAt = args.indexOf("--plugin-dir");
  const pluginDir = pluginAt === -1 ? null : args[pluginAt + 1];
  const addDirAt = args.indexOf("--add-dir");
  const addDir = addDirAt === -1 ? null : args[addDirAt + 1];
  const report = {
    argv: args,
    envNames: Object.keys(process.env)
      .filter((name) => /^(NEON_CLAUDE_|ANTHROPIC_)/.test(name))
      .sort(),
    tokenPresent: Boolean(process.env.NEON_CLAUDE_GATEWAY_TOKEN),
    settingsPath,
    settingsMode: settingsPath
      ? (statSync(settingsPath).mode & 0o777).toString(8)
      : null,
    settings: settingsPath
      ? JSON.parse(readFileSync(settingsPath, "utf8"))
      : null,
    gatewayBase: process.env.NEON_CLAUDE_GATEWAY_BASE ?? null,
    pluginMenu: pluginDir
      ? JSON.parse(readFileSync(join(pluginDir, "menu.json"), "utf8"))
      : null,
    pluginFiles: pluginDir ? listFiles(pluginDir) : null,
    addDirFiles: addDir ? listFiles(addDir) : null,
    routingLog: process.env.NEON_CLAUDE_ROUTING_LOG ?? null,
    sessionStart: null,
  };
  if (process.env.CLAUDE_SHIM_SESSION_START === "1" && report.settings) {
    const env = { ...process.env, ...(report.settings.env ?? {}) };
    if (process.env.CLAUDE_SHIM_BASE_URL) {
      env.ANTHROPIC_BASE_URL = process.env.CLAUDE_SHIM_BASE_URL;
    }
    const input = JSON.stringify({
      session_id: "sess-shim",
      transcript_path: "/x/sess-shim.jsonl",
      hook_event_name: "SessionStart",
      source: "startup",
    });
    report.sessionStart = (report.settings.hooks?.SessionStart ?? [])
      .flatMap((group) => group.hooks ?? [])
      .map((hook) => {
        const out = execSync(hook.command, { input, env }).toString();
        return out ? JSON.parse(out) : null;
      });
  }
  process.stdout.write(`${JSON.stringify({ "claude-shim": report })}\n`);
  const kill = process.env.CLAUDE_SHIM_KILL_PARENT;
  if (kill) {
    // Exit 0 if the launcher never forwards the signal, so the test sees the failure.
    setTimeout(() => process.exit(0), 5000);
    process.kill(process.ppid, kill);
  } else {
    process.exit(Number(process.env.CLAUDE_SHIM_EXIT ?? 0));
  }
}
