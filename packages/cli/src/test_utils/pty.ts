import { type ChildProcess, spawn } from "node:child_process";

const quote = (arg: string): string => `'${arg.replace(/'/g, `'\\''`)}'`;

/**
 * Runs `argv` with a pseudo-terminal as its stdin, stdout, and stderr, through util-linux or BSD
 * `script`. Their arguments differ, and the repository has no pty dependency.
 *
 * `argv[0]` must be an absolute path: the child's `PATH` is usually an empty directory, so that
 * no browser opener exists. `script` reads `/dev/null` unless `input` is set. With `input`, the
 * child's stdin is writable: BSD `script` cannot configure the socket Node passes as stdin, so
 * `cat` copies it into a pipe. End stdin once the input is written, or `cat` keeps the shell alive.
 */
export const spawnInPty = (
	argv: readonly string[],
	env: Record<string, string>,
	{ input = false }: { input?: boolean } = {},
): ChildProcess => {
	const args =
		process.platform === "darwin"
			? ["-q", "/dev/null", ...argv]
			: ["-qefc", argv.map(quote).join(" "), "/dev/null"];
	const options = { env: { SHELL: "/bin/sh", TERM: "xterm", ...env } };
	if (input) {
		const script = ["/usr/bin/script", ...args].map(quote).join(" ");
		return spawn("/bin/sh", ["-c", `/bin/cat | ${script}`], {
			...options,
			stdio: ["pipe", "pipe", "pipe"],
		});
	}
	return spawn("/usr/bin/script", args, {
		...options,
		stdio: ["ignore", "pipe", "pipe"],
	});
};
