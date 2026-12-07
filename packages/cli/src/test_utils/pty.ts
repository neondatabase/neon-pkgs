import { type ChildProcess, spawn } from "node:child_process";

const quote = (arg: string): string => `'${arg.replace(/'/g, `'\\''`)}'`;

/**
 * Runs `argv` with a pseudo-terminal as its stdin, stdout, and stderr, through util-linux or BSD
 * `script`. Their arguments differ, and the repository has no pty dependency.
 *
 * `argv[0]` must be an absolute path: the child's `PATH` is usually an empty directory, so that
 * no browser opener exists. `script` reads `/dev/null` rather than a pipe, because BSD `script`
 * cannot configure a socket, so the child cannot be sent input.
 */
export const spawnInPty = (
	argv: readonly string[],
	env: Record<string, string>,
): ChildProcess => {
	const args =
		process.platform === "darwin"
			? ["-q", "/dev/null", ...argv]
			: ["-qefc", argv.map(quote).join(" "), "/dev/null"];
	return spawn("/usr/bin/script", args, {
		stdio: ["ignore", "pipe", "pipe"],
		env: { SHELL: "/bin/sh", TERM: "xterm", ...env },
	});
};
