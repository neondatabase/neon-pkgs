/**
 * The SessionStart hook every `neon claude` launch installs through its settings, with or
 * without `--smart-routing`. Managed settings outrank the launch's, and some sources of them
 * (MDM profiles, server-managed settings) can't be read before the launch, so the hook checks
 * what Claude Code actually runs with: the `ANTHROPIC_BASE_URL` in its env. On a mismatch it
 * shows a warning to the user and tells the model. It names no value.
 *
 * It also records the session id, so the launcher can print how to resume the session on the
 * gateway after Claude Code exits.
 *
 * Plain Node ESM, built-ins only, shipped as a string like the routing hooks.
 */

/** The hook's dir in the launch dir, and the files in it. */
export const GUARD_SUBDIR = "guard";
export const GUARD_SCRIPT = "session-start.mjs";
export const GUARD_SESSION_FILE = "session.json";

export const GUARD_WARNING =
	"neon claude: Claude Code is not using this launch's Neon AI Gateway. ANTHROPIC_BASE_URL " +
	"in its environment is not the launch's gateway URL, most likely because managed settings " +
	"override it, so requests and the launch's gateway credential may go to another backend. " +
	"Exit, and check Claude Code's managed settings.";

const SOURCE = String.raw`// Written by neon claude. Warns when Claude Code is not using this launch's Neon AI Gateway,
// and remembers the session id for the resume hint. Fails open: on any error it prints nothing.
import { renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const EXPECTED = __EXPECTED__;
const WARNING = __WARNING__;
const SESSION_FILE = __SESSION_FILE__;
const here = dirname(fileURLToPath(import.meta.url));

const readStdin = async () => {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
};

const rememberSession = (payload) => {
  if (typeof payload !== "object" || payload === null || typeof payload.session_id !== "string") return;
  const file = join(here, SESSION_FILE);
  const temp = file + "." + process.pid + ".tmp";
  writeFileSync(temp, JSON.stringify({ session_id: payload.session_id }) + "\n", { mode: 0o600 });
  renameSync(temp, file);
};

const main = async () => {
  try {
    rememberSession(JSON.parse(await readStdin()));
  } catch {
    // No resume hint; the check below still runs.
  }
  const actual = (process.env.ANTHROPIC_BASE_URL || "").replace(/\/+$/, "");
  if (actual === EXPECTED) return undefined;
  return {
    systemMessage: WARNING,
    hookSpecificOutput: {
      hookEventName: "SessionStart",
      additionalContext:
        WARNING + " Tell the user this before doing anything else, and do not repeat any URL or credential.",
    },
  };
};

// A reader that went away is not an error worth failing the session for.
process.stdout.on("error", () => process.exit(0));
const finish = (output) => {
  if (output) process.stdout.write(JSON.stringify(output), () => process.exit(0));
  else process.exit(0);
};
main().then(finish, () => finish(undefined));
`;

/** The script, with the gateway URL it expects (`<base>/anthropic`). Not a secret. */
export const guardHookSource = (expectedBaseUrl: string): string =>
	SOURCE.replace("__EXPECTED__", () =>
		JSON.stringify(expectedBaseUrl.replace(/\/+$/, "")),
	)
		.replace("__WARNING__", () => JSON.stringify(GUARD_WARNING))
		.replace("__SESSION_FILE__", () => JSON.stringify(GUARD_SESSION_FILE));
