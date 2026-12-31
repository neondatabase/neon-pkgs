import { type ChildProcess, spawn } from "node:child_process";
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
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const cli = join(process.cwd(), "dist/cli.js");
const BANNER = "Neon Functions dev server";
const STOPPED = "Stopped the dev server.";

const isAlive = (pid: number) => {
	try {
		return process.kill(pid, 0);
	} catch {
		return false;
	}
};

const get = async (port: number) => {
	const res = await fetch(`http://127.0.0.1:${port}`, {
		signal: AbortSignal.timeout(1000),
	});
	return res.text();
};

/** Three ports the system picked, so that no other `neon dev` on the machine has them. */
const freePorts = async () => {
	const servers = await Promise.all(
		[0, 0, 0].map(async (port) => {
			const server = createServer().listen(port);
			await once(server, "listening");
			return server;
		}),
	);
	return servers.map((server) => {
		const address = server.address();
		server.close();
		if (typeof address !== "object" || !address) {
			throw new Error("Expected a TCP address");
		}
		return address.port;
	});
};

const waitFor = (check: () => void | Promise<void>) =>
	vi.waitFor(check, { timeout: 15_000 });

// Windows has no signal that lets the CLI clean up: `kill` ends it at once.
describe.runIf(process.platform !== "win32")(
	"neon dev processes",
	{
		timeout: 60_000,
	},
	() => {
		let cwd: string;
		let ports: number[];
		let started: { dev: ChildProcess; closed: Promise<unknown[]> }[];

		beforeEach(async () => {
			ports = await freePorts();
			cwd = mkdtempSync(join(tmpdir(), "neon-dev-"));
			mkdirSync(join(cwd, "src"));
			started = [];
		});

		afterEach(async () => {
			for (const { dev, closed } of started) {
				dev.kill("SIGKILL");
				for (const { pid } of processes()) {
					if (isAlive(pid)) process.kill(pid, "SIGKILL");
				}
				await closed;
			}
			rmSync(cwd, { recursive: true, force: true });
		});

		const write = (path: string, contents = "") =>
			writeFileSync(join(cwd, path), contents);
		const waitForFile = (path: string) =>
			waitFor(() => expect(existsSync(join(cwd, path))).toBe(true));

		const startDev = () => {
			const dev = spawn(
				process.execPath,
				[
					cli,
					"dev",
					"--no-analytics",
					"--config-dir",
					cwd,
					"--context-file",
					join(cwd, ".neon"),
				],
				{ cwd, env: { HOME: cwd, PATH: process.env.PATH, CI: "1" } },
			);
			const run = { dev, output: "", closed: once(dev, "close") };
			for (const stream of [dev.stdout, dev.stderr]) {
				stream.on("data", (chunk) => {
					run.output += chunk;
				});
			}
			started.push(run);
			return run;
		};

		const record = (name: string) =>
			`process.getBuiltinModule("node:fs").appendFileSync("processes",
			"${name} " + process.pid + " " + process.env.NEON_DEV_PORT + "\\n");`;
		const processes = () => {
			const path = join(cwd, "processes");
			if (!existsSync(path)) return [];
			return readFileSync(path, "utf8")
				.trim()
				.split("\n")
				.map((line) => {
					const [name, pid, port] = line.split(" ");
					return { name, pid: Number(pid), port: Number(port) };
				});
		};
		const latest = (name: string) => {
			const found = processes()
				.filter((p) => p.name === name)
				.at(-1);
			if (!found) throw new Error(`${name} has not started`);
			return found;
		};

		const waitUntilExists = (path: string) =>
			`while (!process.getBuiltinModule("node:fs").existsSync(${path}))
			await new Promise((resolve) => setTimeout(resolve, 20));`;
		const source = (name: string, setup = "", reply = name) =>
			`${record(name)}\n${setup}\nexport default () => new Response("${reply}");`;
		const writeTwoFunctions = (secondSetup = "") => {
			write(
				"neon.ts",
				`export default { functions: {
				first: { name: "First", source: "./first.ts", dev: { port: ${ports[0]} } },
				second: { name: "Second", source: "./second.ts", dev: { port: ${ports[1]} } },
			} };`,
			);
			write("first.ts", source("first"));
			write("second.ts", source("second", secondSetup));
		};
		const writeSlowlyBuiltFunction = (version: string) => {
			write(
				"neon.ts",
				`import { readFileSync, writeFileSync } from "node:fs";
			export default { functions: { app: {
				name: "App", source: "./src/version", dev: { port: ${ports[0]} },
				async bundler() {
					const version = readFileSync("src/version", "utf8");
					writeFileSync("building-" + version, "");
					${waitUntilExists('"built-" + version')}
					if (version === "broken") throw new Error("invalid entry");
					return { "index.mjs": Buffer.from(
						${JSON.stringify(source("app", "", "VERSION"))}.replace("VERSION", version)
					) };
				},
			} } };`,
			);
			write("src/version", version);
		};

		const waitForReply = (name: string, reply = name) =>
			waitFor(async () =>
				expect(await get(latest(name).port)).toBe(reply),
			);
		const expectNoProcesses = async () => {
			expect(processes().filter(({ pid }) => isAlive(pid))).toEqual([]);
			for (const port of ports) {
				const server = createServer().listen(port);
				await once(server, "listening");
				server.close();
				await once(server, "close");
			}
		};

		describe.each([
			"SIGINT",
			"SIGTERM",
			"SIGHUP",
		] as const)("%s", (signal) => {
			test("stops every Function while one is still starting", async () => {
				writeTwoFunctions(waitUntilExists('"never"'));
				const run = startDev();
				await waitForReply("first");
				await waitFor(() =>
					expect(latest("second").pid).toBeGreaterThan(0),
				);

				run.dev.kill(signal);

				expect(await run.closed).toEqual([null, signal]);
				await expectNoProcesses();
			});

			test("stops every Function while serving", async () => {
				writeTwoFunctions();
				const run = startDev();
				await waitFor(() => expect(run.output).toContain(BANNER));

				run.dev.kill(signal);

				expect(await run.closed).toEqual([0, null]);
				expect(run.output).toContain(STOPPED);
				await expectNoProcesses();
			});
		});

		test("an uncaught error in the CLI stops every Function", async () => {
			writeTwoFunctions();
			write(
				"neon.ts",
				`process.once("SIGUSR2", () => { throw new Error("uncaught"); });
			${readFileSync(join(cwd, "neon.ts"), "utf8")}`,
			);
			const run = startDev();
			await waitFor(() => expect(run.output).toContain(BANNER));

			run.dev.kill("SIGUSR2");

			expect(await run.closed).not.toEqual([0, null]);
			await waitFor(expectNoProcesses);
		});

		// Node throws the first error and emits the second.
		test.each([
			{ execPath: "", error: "The argument 'file' cannot be empty" },
			{ execPath: "/missing", error: "spawn /missing ENOENT" },
		])("a Function that can't be spawned leaves the others running: $error", async ({
			execPath,
			error,
		}) => {
			writeSlowlyBuiltFunction("one");
			write(
				"neon.ts",
				readFileSync(join(cwd, "neon.ts"), "utf8")
					.replace(
						"functions: { app: {",
						`functions: {
						first: { name: "First", source: "./first.ts", dev: { port: ${ports[1]} } },
						app: {`,
					)
					.replace(
						"return {",
						`process.execPath = "${execPath}";\nreturn {`,
					),
			);
			write("first.ts", source("first"));
			const run = startDev();
			await waitForReply("first");
			await waitForFile("building-one");
			write("src/version", "two");
			await waitForFile("building-two");

			write("built-two");

			await waitFor(() => expect(run.output).toContain(BANNER));
			expect(run.output).toContain(`could not start: ${error}`);
			expect(run.output).toMatch(/app +not running/);
			expect(await get(latest("first").port)).toBe("first");
			run.dev.kill("SIGTERM");
			await waitFor(() => expect(run.output).toContain(STOPPED));
			await expectNoProcesses();
		});

		describe("a process that a Function spawned", () => {
			const spawnWorker = (onSigterm: string) =>
				`process.getBuiltinModule("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(
					`process.on("SIGTERM", () => { ${onSigterm} });
				require("node:http").createServer().listen(${ports[2]}, () => { ${record("worker")} });`,
				)}]);`;

			test("gets time to finish on SIGTERM", async () => {
				writeTwoFunctions(
					spawnWorker(
						`setTimeout(() => { require("node:fs").writeFileSync("finished", ""); process.exit(); }, 100);`,
					),
				);
				const run = startDev();
				await waitFor(() => {
					expect(run.output).toContain(BANNER);
					expect(latest("worker").pid).toBeGreaterThan(0);
				});

				run.dev.kill("SIGTERM");

				expect(await run.closed).toEqual([0, null]);
				expect(existsSync(join(cwd, "finished"))).toBe(true);
				await expectNoProcesses();
			});

			test("is killed when it ignores SIGTERM", async () => {
				writeTwoFunctions(spawnWorker(""));
				const run = startDev();
				await waitFor(() => {
					expect(run.output).toContain(BANNER);
					expect(latest("worker").pid).toBeGreaterThan(0);
				});

				run.dev.kill("SIGTERM");

				expect(await run.closed).toEqual([0, null]);
				await expectNoProcesses();
			});

			test("is killed when the Function crashes", async () => {
				writeTwoFunctions(spawnWorker(""));
				const run = startDev();
				await waitFor(() => {
					expect(run.output).toContain(BANNER);
					expect(latest("worker").pid).toBeGreaterThan(0);
				});

				process.kill(latest("second").pid, "SIGKILL");

				await waitFor(() =>
					expect(isAlive(latest("worker").pid)).toBe(false),
				);
				expect(await get(latest("first").port)).toBe("first");
			});
		});

		test("a Function that crashed during startup recovers on the next edit", async () => {
			writeTwoFunctions(
				`${waitUntilExists('"fail"')} throw new Error("second failed");`,
			);
			const run = startDev();
			await waitForReply("first");
			const crashed = latest("first").pid;
			process.kill(crashed, "SIGTERM");
			await waitFor(() => expect(isAlive(crashed)).toBe(false));

			write("fail");
			await waitFor(() => expect(run.output).toContain(BANNER));
			expect(run.output).toMatch(/first +not running/);

			write("first.ts", source("first", "", "edited"));
			await waitForReply("first", "edited");
		});

		describe("an edit during the first build", () => {
			test("replaces that build, which never starts a process", async () => {
				writeSlowlyBuiltFunction("one");
				const run = startDev();
				await waitForFile("building-one");
				write("src/version", "two");
				await waitForFile("building-two");

				write("built-one");
				await delay(500);
				expect(processes()).toEqual([]);
				expect(run.output).not.toContain(BANNER);

				write("built-two");
				await waitFor(() =>
					expect(run.output).toMatch(/app +http:\/\/localhost/),
				);
				expect(await get(latest("app").port)).toBe("two");
				expect(processes()).toHaveLength(1);
			});

			test("doesn't wait for that build once the replacement serves", async () => {
				writeSlowlyBuiltFunction("one");
				const run = startDev();
				await waitForFile("building-one");
				write("src/version", "two");
				await waitForFile("building-two");

				write("built-two");
				await waitFor(() => expect(run.output).toContain(BANNER));

				write("built-one");
				await delay(500);
				expect(await get(latest("app").port)).toBe("two");
				expect(processes()).toHaveLength(1);
			});

			test("exits 1 when the replacement fails too", async () => {
				writeSlowlyBuiltFunction("one");
				const run = startDev();
				await waitForFile("building-one");
				write("src/version", "broken");
				await waitForFile("building-broken");

				write("built-one");
				write("built-broken");

				expect(await run.closed).toEqual([1, null]);
				expect(run.output).toContain("bundle failed: invalid entry");
				expect(run.output).toContain("No function started.");
				expect(run.output).not.toContain(BANNER);
			});
		});

		describe("SIGTERM during a rebuild", () => {
			const stopDuringRebuild = async () => {
				writeSlowlyBuiltFunction("one");
				write("built-one");
				const run = startDev();
				await waitFor(() => expect(run.output).toContain(BANNER));
				write("src/version", "two");
				await waitForFile("building-two");
				run.dev.kill("SIGTERM");
				await waitFor(() => expect(run.output).toContain(STOPPED));
				return run;
			};

			test("the finished build starts no process", async () => {
				const run = await stopDuringRebuild();

				write("built-two");

				expect(await run.closed).toEqual([0, null]);
				expect(processes()).toHaveLength(1);
				expect(run.output).not.toContain("ready http");
				await expectNoProcesses();
			});

			test("a second signal ends a CLI that the build keeps alive", async () => {
				const run = await stopDuringRebuild();

				run.dev.kill("SIGTERM");

				expect(await run.closed).toEqual([null, "SIGTERM"]);
				await expectNoProcesses();
			});
		});
	},
);
