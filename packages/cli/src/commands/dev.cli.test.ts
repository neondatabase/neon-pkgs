import { fork } from "node:child_process";
import { once } from "node:events";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";

const cli = join(process.cwd(), "dist/cli.js");
const names = ["first", "second"];
const cases: { stop: NodeJS.Signals | "exit"; state: string }[] = [
	{ stop: "exit", state: "ready" },
];
if (process.platform !== "win32") {
	cases.push(
		{ stop: "SIGTERM", state: "starting" },
		{ stop: "SIGTERM", state: "ready" },
		{ stop: "SIGHUP", state: "ready" },
		{ stop: "SIGINT", state: "leader exited" },
	);
}

const expectGone = (pid: number) => {
	expect(() => process.kill(pid, 0)).toThrowError(
		expect.objectContaining({ code: "ESRCH" }),
	);
};

test.each(cases)("neon dev releases Function ports on $stop ($state)", async ({
	stop,
	state,
}) => {
	const cwd = mkdtempSync(join(tmpdir(), "neon-dev-stop-"));
	writeFileSync(
		join(cwd, "neon.ts"),
		`${stop === "exit" ? 'process.once("message", () => process.exit(0));' : ""}
			export default { functions: {
				first: { name: "First", source: "./first.ts" },
				second: { name: "Second", source: "./second.ts" },
			} };`,
	);
	for (const name of names) {
		// Hold one import open while its sibling serves, without relying on startup timing.
		writeFileSync(
			join(cwd, `${name}.ts`),
			`import { writeFileSync } from "node:fs";
				import { createServer } from "node:http";
				import { spawn } from "node:child_process";
				const port = Number(process.env.NEON_DEV_PORT);
				writeFileSync("${name}.pid", process.pid + ":" + port);
				if (${state === "leader exited" && name === "second"}) {
					const worker = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
					writeFileSync("worker.pid", String(worker.pid));
				}
				if (${state === "starting" && name === "second"}) {
					await new Promise(() => createServer((_, res) => res.end(String(process.pid))).listen(port));
				}
				export default () => new Response(String(process.pid));`,
		);
	}
	const children = () =>
		names.flatMap((name) => {
			const path = join(cwd, `${name}.pid`);
			if (!existsSync(path)) return [];
			const [pid, port] = readFileSync(path, "utf8")
				.split(":")
				.map(Number);
			return pid > 1 && port > 0 ? [{ pid, port }] : [];
		});
	const worker = join(cwd, "worker.pid");
	const pids = () => {
		const ids = children().map(({ pid }) => pid);
		if (existsSync(worker)) ids.push(Number(readFileSync(worker, "utf8")));
		return ids.filter((pid) => pid > 1);
	};
	const dev = fork(
		cli,
		[
			"dev",
			"--no-analytics",
			"--config-dir",
			cwd,
			"--context-file",
			join(cwd, ".neon"),
		],
		{
			cwd,
			execArgv: [],
			env: { HOME: cwd, PATH: process.env.PATH, CI: "1" },
			silent: true,
		},
	);
	const exited = once(dev, "exit");
	try {
		await vi.waitFor(
			async () => {
				expect(children()).toHaveLength(2);
				for (const { pid, port } of children()) {
					const response = await fetch(`http://127.0.0.1:${port}`, {
						signal: AbortSignal.timeout(1000),
					});
					expect(await response.text()).toBe(String(pid));
				}
			},
			{ timeout: 10000 },
		);
		if (state === "leader exited") {
			const leader = children()[1].pid;
			expect(pids()).toHaveLength(3);
			process.kill(leader, "SIGKILL");
			await vi.waitFor(() => expectGone(leader));
		}
		if (stop === "exit") dev.send("exit");
		else dev.kill(stop);
		await vi.waitFor(
			() => {
				expect(dev.exitCode ?? dev.signalCode).not.toBeNull();
				for (const pid of pids()) expectGone(pid);
			},
			{ timeout: 5000 },
		);
		expect(await exited).toEqual([0, null]);
		for (const { port } of children()) {
			const server = createServer().listen(port);
			await once(server, "listening");
			server.close();
		}
	} finally {
		if (dev.exitCode === null && dev.signalCode === null)
			dev.kill("SIGKILL");
		await exited;
		for (const pid of pids()) {
			try {
				process.kill(pid, "SIGKILL");
			} catch (error) {
				expect(error).toMatchObject({ code: "ESRCH" });
			}
		}
		rmSync(cwd, { recursive: true, force: true });
	}
}, 20000);
