import { execFile } from "node:child_process";
import which from "which";

import { log } from "../log.js";

/**
 * The first Claude Code release `neon claude` supports: the oldest that honours everything
 * the launch-scoped settings rely on.
 */
export const MIN_CLAUDE_VERSION = "2.1.290";

const VERSION_TIMEOUT_MS = 10_000;

const INSTALL_URL = "https://docs.claude.com/en/docs/claude-code/setup";

export const parseClaudeVersion = (output: string): string | undefined =>
	/(\d+\.\d+\.\d+)/.exec(output)?.[1];

export const versionAtLeast = (version: string, minimum: string): boolean => {
	const have = version.split(".").map(Number);
	const need = minimum.split(".").map(Number);
	for (let i = 0; i < 3; i++) {
		if (have[i] !== need[i]) return have[i] > need[i];
	}
	return true;
};

const runVersion = (
	bin: string,
): Promise<{ output: string; error?: NodeJS.ErrnoException }> =>
	new Promise((resolve) => {
		execFile(
			bin,
			["--version"],
			{ timeout: VERSION_TIMEOUT_MS, windowsHide: true },
			(error, stdout, stderr) => {
				resolve({
					output: `${stdout}\n${stderr}`,
					...(error ? { error: error as NodeJS.ErrnoException } : {}),
				});
			},
		);
	});

/**
 * Finds the Claude Code binary and checks its version. A binary that can't be started is an
 * error; a version it doesn't print in a form we can read only warns, since the binary may
 * still work.
 */
export const resolveClaudeBin = async (claudeBin?: string): Promise<string> => {
	const bin = claudeBin ?? (await which("claude", { nothrow: true }));
	if (!bin) {
		throw new Error(
			`Claude Code (claude) is not on your PATH. Install it from ${INSTALL_URL}, or pass --claude-bin <path>.`,
		);
	}
	const { output, error } = await runVersion(bin);
	if (typeof error?.code === "string") {
		throw new Error(`Could not run Claude Code at ${bin}: ${error.code}`);
	}
	const version = parseClaudeVersion(output);
	if (version === undefined) {
		log.warning(
			`Could not read the Claude Code version from \`${bin} --version\`; continuing. neon claude needs Claude Code ${MIN_CLAUDE_VERSION} or newer.`,
		);
		return bin;
	}
	if (!versionAtLeast(version, MIN_CLAUDE_VERSION)) {
		throw new Error(
			`neon claude needs Claude Code ${MIN_CLAUDE_VERSION} or newer; found ${version}. Update it with: claude update`,
		);
	}
	return bin;
};
