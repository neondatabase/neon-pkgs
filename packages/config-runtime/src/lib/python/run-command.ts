import { spawn } from "node:child_process";

export type CommandResult = {
	code: number | null;
	stdout: string;
	stderr: string;
};

/**
 * Run a program to completion and collect its output. A program that can't be started at
 * all (missing, not executable) rejects; one that runs and fails resolves with its code.
 */
export function runCommand(
	command: string,
	args: readonly string[],
	options: {
		cwd?: string | undefined;
		env?: NodeJS.ProcessEnv | undefined;
		/** Written to the program's stdin, which is closed either way. */
		input?: string | undefined;
		/** Called with output as it arrives, for steps long enough to show progress. */
		onOutput?: ((chunk: string) => void) | undefined;
	},
): Promise<CommandResult> {
	return new Promise((resolve, reject) => {
		const child = spawn(command, args, {
			cwd: options.cwd,
			env: options.env ?? process.env,
			stdio: "pipe",
		});
		// A program that exits without reading all of its input makes the write fail with
		// EPIPE. Its exit code and stderr already say what went wrong.
		child.stdin.on("error", () => {});
		child.stdin.end(options.input);
		const stdout: Buffer[] = [];
		const stderr: Buffer[] = [];
		child.stdout.on("data", (chunk: Buffer) => {
			stdout.push(chunk);
			options.onOutput?.(chunk.toString("utf8"));
		});
		child.stderr.on("data", (chunk: Buffer) => {
			stderr.push(chunk);
			options.onOutput?.(chunk.toString("utf8"));
		});
		child.on("error", reject);
		child.on("close", (code) =>
			resolve({
				code,
				stdout: Buffer.concat(stdout).toString("utf8"),
				stderr: Buffer.concat(stderr).toString("utf8"),
			}),
		);
	});
}
