#! /usr/bin/env node

// A Claude Code mock for `neon claude` tests.
// `--version` prints CLAUDE_SHIM_VERSION (default 2.1.325). Any other call prints one JSON
// object to stdout: the argv, the names (never the values) of the env vars the launcher
// sets, whether the gateway token is present, and the --settings file's path, mode and JSON.
// CLAUDE_SHIM_EXIT sets the exit code. CLAUDE_SHIM_KILL_PARENT=SIGTERM signals the launcher
// and waits to be signalled back, to check signal forwarding.
const { readFileSync, statSync } = require("node:fs");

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
  };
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
