import { fork } from "node:child_process";
import { once } from "node:events";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, test, vi } from "vitest";

const cli = join(process.cwd(), "dist/cli.js");
const startDev = (cwd: string) => {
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
	const closed = once(dev, "close");
	const messages: unknown[] = [];
	dev.on("message", (message) => messages.push(message));
	let output = "";
	for (const stream of [dev.stdout, dev.stderr]) {
		stream?.on("data", (chunk) => {
			output += chunk;
		});
	}
	const cleanup = async (pids: number[]) => {
		if (dev.exitCode === null && dev.signalCode === null)
			dev.kill("SIGKILL");
		for (const pid of pids) killIfRunning(pid);
		await closed;
		rmSync(cwd, { recursive: true, force: true });
	};
	return { dev, closed, messages, output: () => output, cleanup };
};

const waitFor = (check: () => void | Promise<void>) =>
	vi.waitFor(check, { timeout: 10000 });

const get = async (port: number) => {
	const res = await fetch(`http://127.0.0.1:${port}`, {
		signal: AbortSignal.timeout(1000),
	});
	return res.text();
};

test.each([
	"success",
	"failure",
	"replacement first",
	"interrupt",
])("neon dev waits for the current initial build: %s", async (scenario) => {
	const cwd = mkdtempSync(join(tmpdir(), "neon-dev-initial-"));
	mkdirSync(join(cwd, "src"));
	const source = join(cwd, "src/version");
	writeFileSync(source, "first");
	writeFileSync(
		join(cwd, "neon.ts"),
		`import { readFileSync } from "node:fs";
			export default { functions: { app: {
				name: "App", source: "./src",
				async bundler() {
					const version = readFileSync("src/version", "utf8");
					process.send(version);
					await new Promise(resolve => process.on("message", function release(msg) {
						if (msg === "interrupt") process.emit("SIGINT");
						if (msg !== version && msg !== "interrupt") return;
						process.off("message", release);
						resolve();
					}));
					setImmediate(() => process.send("finished " + version));
					if (version === "second") {
						if (${scenario === "failure"}) throw Error("invalid entry");
						if (${scenario !== "interrupt"}) process.once("message", () => process.emit("SIGINT"));
					}
					return { "index.mjs": Buffer.from(\`
						import { writeFileSync } from "node:fs";
						writeFileSync("pid", String(process.pid));
						writeFileSync("port", process.env.NEON_DEV_PORT);
						export default () => new Response("\${version}");
					\`) };
				},
			} } };`,
	);
	const { dev, closed, messages, output, cleanup } = startDev(cwd);
	const banner = "Neon Functions dev server";
	try {
		await waitFor(() => expect(messages).toContain("first"));
		writeFileSync(source, "second");
		await waitFor(() => expect(messages).toContain("second"));
		if (scenario !== "replacement first") {
			dev.send("first");
			await waitFor(() => expect(messages).toContain("finished first"));
			expect(output()).not.toContain(banner);
		}
		dev.send(scenario === "interrupt" ? "interrupt" : "second");
		if (scenario === "success" || scenario === "replacement first") {
			await waitFor(() =>
				expect(output()).toMatch(/app\s+http:\/\/localhost:/),
			);
			expect(output()).toContain(banner);
			const port = Number(readFileSync(join(cwd, "port"), "utf8"));
			expect(output()).toMatch(
				new RegExp(`app\\s+http://localhost:${port}`),
			);
			expect(await get(port)).toBe("second");
			dev.send("first");
		}
		await waitFor(() => expect(dev.exitCode).not.toBeNull());
		expect(await closed).toEqual([scenario === "failure" ? 1 : 0, null]);
		if (scenario === "failure" || scenario === "interrupt")
			expect(output()).not.toContain(banner);
		if (scenario === "failure") {
			expect(output()).toContain("bundle failed: invalid entry");
			expect(output()).toContain("No function started");
		}
	} finally {
		const path = join(cwd, "pid");
		await cleanup(
			existsSync(path) ? [Number(readFileSync(path, "utf8"))] : [],
		);
	}
}, 30000);

test("only the latest live reload can publish assets and announce readiness", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "neon-dev-reload-"));
	mkdirSync(join(cwd, "src"));
	const source = join(cwd, "src", "version");
	writeFileSync(source, "1");
	writeFileSync(
		join(cwd, "neon.ts"),
		`import { readFileSync } from "node:fs";
		export default { functions: { assets: {
			name: "Assets", source: "./src",
			async bundler() {
				const version = readFileSync("src/version");
				if (["2", "4"].includes(String(version))) {
					process.send("building " + version);
					await new Promise(resolve => process.once("message", resolve));
					if (String(version) === "4") process.emit("SIGINT");
					setImmediate(() => process.send("finished " + version));
				}
				return {
					"version": version,
					"index.mjs": Buffer.from(\`
						import { readFileSync, writeFileSync } from "node:fs";
						writeFileSync("pid", String(process.pid));
						writeFileSync("port", process.env.NEON_DEV_PORT);
						export default () => new Response(process.pid + ":" +
							readFileSync(new URL("./version", import.meta.url)));
					\`),
				};
			},
		} } };`,
	);
	const { dev, closed, messages, output, cleanup } = startDev(cwd);
	try {
		await waitFor(() =>
			expect(output()).toContain("Neon Functions dev server"),
		);
		const port = Number(readFileSync(join(cwd, "port"), "utf8"));
		expect(await get(port)).toMatch(/^\d+:1$/);
		writeFileSync(source, "2");
		await waitFor(() => expect(messages).toContain("building 2"));
		writeFileSync(source, "3");
		await waitFor(() => expect(output()).toContain("ready http"));
		const latest = await get(port);
		expect(latest).toMatch(/^\d+:3$/);
		dev.send("release");
		await waitFor(() => expect(messages).toContain("finished 2"));
		expect(await get(port)).toBe(latest);

		writeFileSync(source, "4");
		await waitFor(() => expect(messages).toContain("building 4"));
		dev.send("stop");
		await waitFor(() => expect(dev.exitCode).toBe(0));
		await closed;
		expect(output()).toContain("Stopped the dev server.");
		expect(output().match(/ready http/g)).toHaveLength(1);
		expect(
			existsSync(join(cwd, "node_modules", ".neon-dev", "assets")),
		).toBe(false);
	} finally {
		const path = join(cwd, "pid");
		await cleanup(
			existsSync(path) ? [Number(readFileSync(path, "utf8"))] : [],
		);
	}
}, 30000);

test.each([
	"hung reload",
	"slow flush",
])("neon dev cleanup deadline: %s", async (scenario) => {
	const cwd = mkdtempSync(join(tmpdir(), "neon-dev-deadline-"));
	mkdirSync(join(cwd, "src"));
	const source = join(cwd, "src", "index.mjs");
	writeFileSync(
		source,
		`import { writeFileSync } from "node:fs";
		writeFileSync("pid", String(process.pid));
		export default () => new Response("ok");`,
	);
	writeFileSync(
		join(cwd, "neon.ts"),
		`import { readFileSync, writeFileSync } from "node:fs";
		export default { functions: { app: {
			name: "App", source: "./src/index.mjs",
			async bundler() {
				const entry = readFileSync("src/index.mjs");
				const reload = entry.includes("reload");
				process.send(reload ? "reload" : "initial");
				if (reload) {
					process.emit("SIGINT");
					if (${scenario === "hung reload"}) {
						await new Promise(() => setInterval(() => {}, 1000));
					}
					// Keep the CLI alive after the command returns, as an analytics flush can.
					process.once("beforeExit", () => setTimeout(() => writeFileSync("flushed", ""), 3200));
				}
				return { "index.mjs": entry };
			},
		} } };`,
	);
	const { dev, closed, messages, output, cleanup } = startDev(cwd);
	try {
		await waitFor(() =>
			expect(output()).toContain("Neon Functions dev server"),
		);
		// An immediate edit could mask a pid-triggered reload inside the 150 ms debounce.
		await delay(300);
		expect(messages).toEqual(["initial"]);
		const started = performance.now();
		writeFileSync(source, "// reload");
		await vi.waitFor(() => expect(dev.exitCode).not.toBeNull(), {
			timeout: 6000,
		});
		await closed;
		expect(messages).toEqual(["initial", "reload"]);
		expect(performance.now() - started).toBeGreaterThanOrEqual(3000);
		if (scenario === "hung reload") {
			expect(dev.exitCode).toBe(1);
			expect(output()).not.toContain("Stopped the dev server.");
		} else {
			expect(dev.exitCode).toBe(0);
			expect(output()).toContain("Stopped the dev server.");
			expect(existsSync(join(cwd, "flushed"))).toBe(true);
		}
	} finally {
		const path = join(cwd, "pid");
		await cleanup(
			existsSync(path) ? [Number(readFileSync(path, "utf8"))] : [],
		);
	}
}, 20000);

const names = ["first", "second"];
const cases: { stop: NodeJS.Signals | "exit" | "ipc"; state: string }[] = [
	{ stop: "exit", state: "ready" },
	{ stop: "ipc", state: "after reload" },
];
if (process.platform !== "win32") {
	cases.push(
		{ stop: "SIGTERM", state: "starting" },
		{ stop: "SIGTERM", state: "ready" },
		{ stop: "SIGHUP", state: "ready" },
		{ stop: "SIGINT", state: "leader exited" },
		{ stop: "SIGTERM", state: "cooperative worker" },
		{ stop: "SIGTERM", state: "resistant worker" },
	);
}

const expectGone = (pid: number) => {
	expect(() => process.kill(pid, 0)).toThrowError(
		expect.objectContaining({ code: "ESRCH" }),
	);
};

const killIfRunning = (pid: number) => {
	if (!(pid > 1)) return;
	try {
		process.kill(pid, "SIGKILL");
	} catch (error) {
		expect(error).toMatchObject({ code: "ESRCH" });
	}
};

if (process.platform !== "win32") {
	test("a spawn error stops serving siblings even with a pending build", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-dev-spawn-"));
		mkdirSync(join(cwd, "src"));
		const info = join(cwd, "server");
		writeFileSync(
			join(cwd, "src/app.ts"),
			`import { writeFileSync } from "node:fs";
			writeFileSync("server", process.pid + ":" + process.env.NEON_DEV_PORT);
			export default () => new Response("ok");`,
		);
		writeFileSync(
			join(cwd, "neon.ts"),
			`export default { functions: {
				app: { name: "App", source: "./src/app.ts" },
				pending: {
					name: "Pending", source: "./src",
					async bundler() {
						process.send("pending");
						await new Promise(() => setInterval(() => {}, 1000));
					},
				},
				large: {
					name: "Large", source: "./src",
					env: { PADDING: "x".repeat(3 * 1024 * 1024) },
					async bundler() {
						process.send("waiting");
						await new Promise(resolve => process.once("message", resolve));
						return { "index.mjs": Buffer.from("export default () => new Response()") };
					},
				},
			} };`,
		);
		const { dev, closed, messages, output, cleanup } = startDev(cwd);
		const server = () => readFileSync(info, "utf8").split(":").map(Number);
		try {
			await waitFor(async () => {
				expect(messages).toContain("pending");
				expect(messages).toContain("waiting");
				expect(await get(server()[1])).toBe("ok");
			});
			const [pid, port] = server();
			dev.send("spawn");
			await waitFor(() => expectGone(pid));
			dev.kill("SIGTERM");
			await vi.waitFor(() => expect(dev.exitCode).toBe(1), {
				timeout: 5000,
			});
			await closed;
			expect(output().match(/spawn E2BIG/g)).toHaveLength(1);
			const rebound = createServer().listen(port);
			await once(rebound, "listening");
			rebound.close();
		} finally {
			await cleanup(existsSync(info) ? [server()[0]] : []);
		}
	}, 20000);
}

test.each(cases)("neon dev releases Function ports on $stop ($state)", async ({
	stop,
	state,
}) => {
	const cwd = mkdtempSync(join(tmpdir(), "neon-dev-stop-"));
	const hasWorker = state.endsWith("worker") || state === "leader exited";
	writeFileSync(
		join(cwd, "neon.ts"),
		`import { subscribe } from "node:diagnostics_channel";
			${stop === "exit" ? 'process.once("message", () => process.exit(0));' : ""}
			// Both Function planning and env resolution evaluate neon.ts.
			if (${stop === "ipc"} && !process.listenerCount("message")) {
				process.once("message", () => process.emit("SIGINT"));
				if (process.platform === "win32") {
					let active = 0;
					subscribe("child_process", ({ process: child }) => {
						child.once("spawn", () => {
							if (child.spawnfile !== "taskkill") return;
							process.send(++active);
							child.once("close", () => active--);
						});
					});
				}
			}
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
				if (${hasWorker && name === "second"}) {
					spawn(process.execPath, ["-e", \`
						process.on("SIGTERM", () => {
							if (${state === "cooperative worker"}) setTimeout(() => process.exit(0), 50);
						});
						setInterval(() => {}, 1000);
						require("node:fs").writeFileSync("worker.pid", String(process.pid));
					\`]);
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
	const { dev, closed, messages: taskkills, cleanup } = startDev(cwd);
	try {
		await waitFor(async () => {
			expect(children()).toHaveLength(2);
			if (hasWorker) expect(pids()).toHaveLength(3);
			for (const { pid, port } of children())
				expect(await get(port)).toBe(String(pid));
		});
		if (state === "leader exited") {
			const leader = children()[1].pid;
			expect(pids()).toHaveLength(3);
			process.kill(leader, "SIGKILL");
			await vi.waitFor(() => expectGone(leader));
		}
		if (stop === "ipc") {
			const [first, second] = children();
			const path = join(cwd, "second.ts");
			writeFileSync(path, `${readFileSync(path, "utf8")}\n// changed`);
			await vi.waitFor(
				() => {
					if (process.platform === "win32")
						expect(taskkills).toEqual([1]);
					else expectGone(second.pid);
				},
				{ timeout: 5000 },
			);
			expect(await get(first.port)).toBe(String(first.pid));
			await waitFor(async () => {
				expectGone(second.pid);
				expect(await get(second.port)).toBe(String(children()[1].pid));
			});
		}
		const started = performance.now();
		if (stop === "exit" || stop === "ipc") dev.send(stop);
		else dev.kill(stop);
		await vi.waitFor(
			() => {
				expect(dev.exitCode ?? dev.signalCode).not.toBeNull();
				for (const pid of pids()) expectGone(pid);
			},
			{ timeout: 5000 },
		);
		expect(await closed).toEqual([0, null]);
		if (stop === "ipc" && process.platform === "win32")
			expect(taskkills).toEqual([1, 1, 2]);
		const elapsed = performance.now() - started;
		if (state === "cooperative worker") expect(elapsed).toBeLessThan(1500);
		if (state === "resistant worker")
			expect(elapsed).toBeGreaterThanOrEqual(1900);
		for (const { port } of children()) {
			const server = createServer().listen(port);
			await once(server, "listening");
			server.close();
		}
	} finally {
		await cleanup(pids());
	}
}, 20000);
