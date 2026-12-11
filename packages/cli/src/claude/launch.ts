import {
	type ChildProcess,
	type StdioOptions,
	spawn,
} from "node:child_process";
import {
	chmod,
	mkdir,
	mkdtemp,
	readdir,
	rm,
	writeFile,
} from "node:fs/promises";
import { constants, tmpdir } from "node:os";
import { dirname, join } from "node:path";

/**
 * A private temp dir for one launch: the settings file, the smart-routing plugin, and
 * anything else a launch needs to hand Claude Code by path. Removed on exit.
 */
export type LaunchDir = {
	path: string;
	/**
	 * Writes `name`, a path relative to the dir, with mode 0600 and returns its path. Missing
	 * parent dirs are created with mode 0700.
	 */
	writePrivateFile: (name: string, content: string) => Promise<string>;
	/**
	 * Makes `name`, a dir relative to the launch dir, read-only to everyone: files 0400, dirs
	 * 0500. `remove` restores write access first.
	 */
	makeReadOnly: (name: string) => Promise<void>;
	remove: () => Promise<void>;
};

/** Every dir under `dir`, `dir` included, parents first. */
const dirsUnder = async (dir: string): Promise<string[]> => {
	const dirs = [dir];
	for (const entry of await readdir(dir, { withFileTypes: true })) {
		if (entry.isDirectory()) {
			dirs.push(...(await dirsUnder(join(dir, entry.name))));
		}
	}
	return dirs;
};

export const createLaunchDir = async (): Promise<LaunchDir> => {
	// mkdtemp creates the dir with mode 0700.
	const path = await mkdtemp(join(tmpdir(), "neon-claude-"));
	const readOnly: string[] = [];
	return {
		path,
		writePrivateFile: async (name, content) => {
			const file = join(path, name);
			await mkdir(dirname(file), { recursive: true, mode: 0o700 });
			await writeFile(file, content, { mode: 0o600, flag: "wx" });
			return file;
		},
		makeReadOnly: async (name) => {
			const dirs = await dirsUnder(join(path, name));
			// Children first, so each dir is still writable while its entries change.
			for (const dir of [...dirs].reverse()) {
				for (const entry of await readdir(dir, {
					withFileTypes: true,
				})) {
					if (entry.isFile())
						await chmod(join(dir, entry.name), 0o400);
				}
				await chmod(dir, 0o500);
			}
			readOnly.push(...dirs);
		},
		remove: async () => {
			// rm can't unlink entries of a dir without write access.
			for (const dir of readOnly) {
				await chmod(dir, 0o700).catch(() => {});
			}
			await rm(path, { recursive: true, force: true });
		},
	};
};

/** A child killed by a signal exits like a shell reports it: 128 + the signal number. */
export const exitCodeFor = (
	code: number | null,
	signal: NodeJS.Signals | null,
): number => {
	if (code !== null) return code;
	const number = signal ? constants.signals[signal] : undefined;
	return number === undefined ? 1 : 128 + number;
};

/** SIGHUP is the terminal closing, the most common way a session ends without a clean exit. */
const RELAYED_SIGNALS: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];

/**
 * Keeps this process alive through SIGINT, SIGTERM, and SIGHUP so cleanup still runs, and
 * passes each one on to Claude Code once it has started. A signal that arrives before then
 * is remembered, so the caller can skip the launch and go straight to cleanup.
 */
export class SignalRelay {
	received?: NodeJS.Signals;
	private child?: ChildProcess;
	private readonly aborted = new AbortController();
	/** Aborted by the first signal, to cut short whatever the launch is waiting for. */
	readonly signal = this.aborted.signal;
	private readonly onSignal = (signal: NodeJS.Signals) => {
		this.received ??= signal;
		this.aborted.abort();
		const child = this.child;
		if (child && child.exitCode === null && child.signalCode === null) {
			child.kill(signal);
		}
	};

	start(): this {
		for (const signal of RELAYED_SIGNALS) process.on(signal, this.onSignal);
		return this;
	}

	attach(child: ChildProcess): void {
		this.child = child;
	}

	stop(): void {
		for (const signal of RELAYED_SIGNALS)
			process.off(signal, this.onSignal);
	}
}

/** Runs Claude Code and resolves with the exit code this process should exit with. */
export const spawnClaude = (
	bin: string,
	args: readonly string[],
	env: NodeJS.ProcessEnv,
	options: { stdio?: StdioOptions; relay?: SignalRelay } = {},
): Promise<number> =>
	new Promise((resolve, reject) => {
		const child = spawn(bin, args, {
			stdio: options.stdio ?? "inherit",
			env,
		});
		options.relay?.attach(child);
		child.on("error", reject);
		child.on("exit", (code, signal) => resolve(exitCodeFor(code, signal)));
	});
