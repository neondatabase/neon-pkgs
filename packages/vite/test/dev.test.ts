import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { request as httpsRequest } from "node:https";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { type NeonOptions, neon } from "@neon/vite";
import { createServer } from "vite";
import { expect, onTestFinished, test, vi } from "vitest";
import {
	branch,
	clientOf,
	collectLogs,
	copyFixture,
	startApp,
	viteConfig,
	writeDotenv,
} from "./app";

const json = async (url: string) => (await fetch(url)).json();

test("each Function has its own port, the branch's variables and the origin Vite serves", async () => {
	const { client, origin } = await startApp(await copyFixture());
	const api = client.functionUrl("api");
	const chat = client.functionUrl("chat");
	expect(api).toMatch(/^http:\/\/localhost:\d+$/);
	expect(new Set([api, chat, origin]).size).toBe(3);

	const ports = {
		api: Number(new URL(api).port),
		chat: Number(new URL(chat).port),
	};
	expect(await json(`${api}/environment`)).toEqual({
		branch: branch.NEON_BRANCH_ID,
		database: branch.DATABASE_URL,
		greeting: "hello, Ana",
		origin,
		ports: JSON.stringify(ports),
	});
	// One Function reaches another on localhost too.
	expect(await json(chat)).toMatchObject({ api });
	expect(() => client.functionUrl("missing")).toThrow("Those are: ");
});

test("call sends params, query, payload, headers and credentials", async () => {
	const { client, origin } = await startApp(await copyFixture());
	const { call, functionUrl } = client;
	const project = { id: "p/1", name: "Ä", due: "2026-12-21T00:00:00.000Z" };

	expect(await call("projects.create", { payload: [project] })).toEqual({
		created: [project],
	});
	expect(
		await call("projects.find", {
			params: { id: "a b/c" },
			query: { tags: ["x", "y&z"], limit: "5" },
		}),
	).toEqual({ id: "a b/c", tags: ["x", "y&z"], limit: 5 });
	expect(
		await call("projects.remove", { params: { id: "p1" } }),
	).toBeUndefined();
	expect(
		await call("whoami", undefined, { headers: { "x-trace": "t1" } }),
	).toMatchObject({ trace: "t1" });

	const failing = call("whoami", undefined, { headers: { "x-fail": "1" } });
	await expect(failing).rejects.toMatchObject({
		name: "CallError",
		endpoint: "whoami",
		status: 409,
		body: { reason: "asked to" },
	});
	await expect(
		call("projects.remove", { params: { id: ".." } }),
	).rejects.toThrow('".." is not a valid "id"');
	const abort = AbortSignal.abort();
	await expect(
		call("whoami", undefined, { signal: abort }),
	).rejects.toThrow();

	const preflight = await fetch(`${functionUrl("api")}/projects`, {
		method: "OPTIONS",
		headers: { origin, "access-control-request-method": "POST" },
	});
	expect(preflight.headers.get("access-control-allow-origin")).toBe(origin);
	expect(preflight.headers.get("access-control-allow-credentials")).toBe(
		"true",
	);
});

test("editing server code restarts its Function, and a syntax error keeps the last version", async () => {
	const root = await copyFixture();
	const { lines, logger } = collectLogs();
	const { client } = await startApp(root, { customLogger: logger });
	const api = client.functionUrl("api");
	const { pid } = await json(client.functionUrl("chat"));
	const greeting = async () => (await json(`${api}/environment`)).greeting;
	const edit = (text: string) =>
		writeFile(join(root, "server/greeting.ts"), text);

	await edit("export const greeting = ;");
	await vi.waitFor(
		() => expect(lines.join("\n")).toContain("Unexpected"),
		10_000,
	);
	expect(await greeting()).toBe("hello, Ana");
	await edit('export const greeting = "bye";');
	await vi.waitFor(
		async () => expect(await greeting()).toBe("bye, Ana"),
		10_000,
	);
	expect(await json(client.functionUrl("chat"))).toMatchObject({ pid });
});

test("a request sent as soon as Vite sees an edit gets the new code, after edits in a row too", async () => {
	const root = await copyFixture();
	const { client, server } = await startApp(root);
	const api = client.functionUrl("api");
	const { pid } = await json(client.functionUrl("chat"));
	const path = join(root, "server/greeting.ts");
	// Linux watches each directory on its own, and later than the one that startApp waits for.
	await vi.waitFor(() =>
		expect(server.watcher.getWatched()[join(root, "server")]).toContain(
			"greeting.ts",
		),
	);
	// Listens after the plugin, which starts the build on the same event.
	const edit = async (text: string) => {
		let onEvent: (event: string, file: string) => void = () => {};
		const seen = new Promise<void>((resolve) => {
			onEvent = (_, file) => file === path && resolve();
		});
		const timeout = new AbortController();
		const missing = delay(10_000, undefined, {
			signal: timeout.signal,
		}).then(
			() => {
				throw new Error(`Vite reported no change of ${path}`);
			},
			() => {},
		);
		server.watcher.on("all", onEvent);
		try {
			await writeFile(path, text);
			await Promise.race([seen, missing]);
		} finally {
			timeout.abort();
			server.watcher.off("all", onEvent);
		}
	};

	await edit('export const greeting = "bye";');
	expect((await json(`${api}/environment`)).greeting).toBe("bye, Ana");
	await edit('export const greeting = "one";');
	// The watcher drops a change of a file within 50 ms of the last one. Often still during the build.
	await delay(100);
	await edit('export const greeting = "two";');
	expect((await json(`${api}/environment`)).greeting).toBe("two, Ana");
	// Only the Function that imports the file starts again.
	expect(await json(client.functionUrl("chat"))).toMatchObject({ pid });
});

test("the browser gets the client modules, and an error for server code", async () => {
	const root = await copyFixture();
	const { origin } = await startApp(root);
	const get = async (path: string) => {
		const response = await fetch(`${origin}${path}`);
		return { status: response.status, text: await response.text() };
	};
	expect((await get("/web/main.ts")).status).toBe(200);
	const endpoints = await get("/@id/__x00__virtual:neon/endpoints");
	expect(endpoints.status).toBe(200);
	expect(endpoints.text).toContain("projects.create");

	await writeFile(
		join(root, "web/bad.ts"),
		'import { greeting } from "../server/greeting";\nconsole.log(greeting);\n',
	);
	const bad = await get("/web/bad.ts");
	expect(bad.status).toBe(500);
	expect(bad.text).toContain("web/bad.ts imports server/greeting.ts");
});

test("the terminal shows the URL of each Function, and which one exits", async () => {
	const { lines, logger } = collectLogs();
	const { client, server } = await startApp(await copyFixture(), {
		customLogger: logger,
	});
	server.printUrls();
	expect(lines.at(-1)).toBe(
		`[neon] chat is on ${client.functionUrl("chat")}`,
	);
	await fetch(`${client.functionUrl("chat")}/crash`);
	await vi.waitFor(
		() => expect(lines).toContain("[chat] exited with code 3"),
		5000,
	);
});

test("editing the API definition updates call", async () => {
	const root = await copyFixture();
	const { server } = await startApp(root);
	for (const [file, from, to] of [
		["functions/api.ts", 'handle("whoami"', 'handle("me"'],
		["shared/api.ts", '"whoami", "/whoami"', '"me", "/whoami"'],
	] as const) {
		const source = readFileSync(join(root, file), "utf8");
		expect(source).toContain(from);
		await writeFile(join(root, file), source.replace(from, to));
	}
	await vi.waitFor(async () => {
		const { call } = clientOf(await server.ssrLoadModule("/web/main.ts"));
		// @ts-expect-error the new name is not in the types of the fixture
		expect(await call("me")).toMatchObject({ trace: "" });
	}, 10_000);
});

test("changing neon.ts restarts Vite on the same ports, and closing stops every Function", async () => {
	const root = await copyFixture();
	const { client, server } = await startApp(root);
	const urls = [client.functionUrl("api"), client.functionUrl("chat")];
	const path = join(root, "neon.ts");
	const source = readFileSync(path, "utf8");
	await writeFile(path, source.replace("process.env.GREETING", '"Ben"'));
	await vi.waitFor(async () => {
		expect((await json(`${urls[0]}/environment`)).greeting).toBe(
			"hello, Ben",
		);
	}, 15_000);

	await server.close();
	for (const url of urls) await expect(fetch(url)).rejects.toThrow();
});

test("two servers of one project keep their own Functions", async () => {
	const root = await copyFixture();
	const first = await startApp(root);
	const second = await startApp(root);
	expect(first.origin).not.toBe(second.origin);
	for (const { client, origin } of [first, second]) {
		const url = `${client.functionUrl("api")}/environment`;
		expect(await json(url)).toMatchObject({ origin });
	}
});

test("two servers of one project keep their ports when both restart", async () => {
	const root = await copyFixture();
	const servers = [await startApp(root), await startApp(root)];
	const urls = servers.map(({ client }) => client.functionUrl("api"));
	await Promise.all(servers.map(({ server }) => server.restart()));
	for (const [i, { origin }] of servers.entries()) {
		expect(await json(`${urls[i]}/environment`)).toMatchObject({ origin });
	}
});

test("a Function that never finishes loading does not block a restart or closing", async () => {
	const root = await copyFixture();
	const { client, server } = await startApp(root);
	const path = join(root, "functions/chat.ts");
	const source = readFileSync(path, "utf8");
	const chat = client.functionUrl("chat");
	const { pid } = await json(chat);
	await writeFile(
		path,
		`await new Promise(() => setInterval(() => {}, 1000));\n${source}`,
	);
	await vi.waitFor(
		() => expect(() => process.kill(pid, 0)).toThrow(),
		10_000,
	);
	await writeFile(path, `${source}\nconsole.log("loaded");\n`);
	await vi.waitFor(async () => {
		expect((await json(chat)).pid).not.toBe(pid);
	}, 10_000);
	await server.close();
});

test("a PORT in the environment is left to the app", async () => {
	const other = createHttpServer().listen(0);
	onTestFinished(() => void other.close());
	const address = other.address();
	vi.stubEnv("PORT", String(typeof address === "object" && address?.port));
	const { client } = await startApp(await copyFixture());
	vi.unstubAllEnvs();
	expect(await json(client.functionUrl("chat"))).toHaveProperty("pid");
});

test("a taken port is skipped", async () => {
	const other = createHttpServer().listen(8787);
	onTestFinished(() => void other.close());
	other.on("error", () => {});
	const { client } = await startApp(await copyFixture());
	expect(client.functionUrl("api")).not.toBe("http://localhost:8787");
});

test("HTTPS in Vite serves the Functions over HTTPS with the same certificate", async () => {
	const root = await copyFixture();
	const [key, cert] = [join(root, "key.pem"), join(root, "cert.pem")];
	const subject = ["-subj", "/CN=localhost", "-days", "1", "-nodes"];
	execFileSync(
		"openssl",
		[
			"req",
			"-x509",
			"-newkey",
			"rsa:2048",
			"-keyout",
			key,
			"-out",
			cert,
			...subject,
		],
		{ stdio: "ignore" },
	);
	// Vite reads both, paths and content.
	const https = { key, cert: readFileSync(cert) };
	const { client, origin } = await startApp(root, { server: { https } });
	expect(origin).toMatch(/^https:/);
	const url = `${client.functionUrl("api")}/environment`;
	expect(url).toMatch(/^https:/);
	const body = await new Promise<string>((resolve, reject) => {
		httpsRequest(url, { ca: https.cert }, (response) => {
			let text = "";
			response.on("data", (chunk) => {
				text += chunk;
			});
			response.on("end", () => resolve(text));
		})
			.on("error", reject)
			.end();
	});
	expect(JSON.parse(body)).toMatchObject({ origin });
});

const start = async (root: string, options: NeonOptions = {}) => {
	const plugins = [neon(options)];
	const server = await createServer(viteConfig(root, { plugins }));
	await server.close();
};

test("missing, foreign and overridden variables stop startup by name", async () => {
	const unlinked = await copyFixture({ GREETING: "Ana" });
	await expect(start(unlinked)).rejects.toThrow(
		/^DATABASE_URL, .* not set in .*Run `neon env pull`/,
	);
	await expect(start(unlinked)).rejects.toThrow(
		"Run the app's setup command if it has one, or `neon deploy`.",
	);
	await rm(join(unlinked, ".neon"));
	await expect(start(unlinked)).rejects.toThrow("Run `neon link`");

	const foreign = await copyFixture({
		...branch,
		GREETING: "Ana",
		NEON_BRANCH: "main",
	});
	await expect(start(foreign)).rejects.toThrow(
		"belong to branch main, and the linked branch is dev",
	);

	const overridden = await copyFixture();
	vi.stubEnv("DATABASE_URL", "postgres://user:secret@other.example.com/db");
	const failure = await start(overridden).catch(String);
	vi.unstubAllEnvs();
	expect(failure).toContain("Your environment overrides DATABASE_URL");
	expect(failure).not.toMatch(/secret|pass/);
});

test("the errors of an app that is not set up name its setup command", async () => {
	const setupCommand = "npm run setup";
	const root = await copyFixture({ GREETING: "Ana" });
	const missing = await start(root, { setupCommand }).catch(String);
	expect(missing).toMatch(
		/DATABASE_URL, .* not set in .*Run `npm run setup`/,
	);
	expect(missing).not.toContain("env pull");

	// Setup writes such a variable, and it can also be one that somebody has to fill in.
	await writeDotenv(root, branch);
	await expect(start(root, { setupCommand })).rejects.toThrow(
		/"GREETING" for function "api" is required and unset[\s\S]*If you have not run `npm run setup` yet, run it first/,
	);

	await writeDotenv(root, { ...branch, NEON_BRANCH: "main" });
	await expect(start(root, { setupCommand })).rejects.toThrow(
		/belong to branch main.* Run `neon env pull`/,
	);
	await rm(join(root, ".neon"));
	await rm(join(root, ".env.local"));
	await expect(start(root, { setupCommand })).rejects.toThrow(
		"Run `neon link`",
	);
});

/** Every variable of a branch other than the one in `.neon` and `.env.local`. */
const otherBranch = {
	DATABASE_URL: "postgres://user:secret@other.example.com/neondb",
	DATABASE_URL_UNPOOLED: "postgres://user:secret@other-direct.example.com/db",
	NEON_BRANCH: "other",
	NEON_BRANCH_ID: "br-other-1",
	NEON_FUNCTION_HOST_SUFFIX: ".compute.c-3.us-east-1.aws.neon.tech",
};

function stubEnvironment(variables: Record<string, string>) {
	for (const [key, value] of Object.entries(variables)) {
		vi.stubEnv(key, value);
	}
	onTestFinished(() => void vi.unstubAllEnvs());
}

test("NEON_ENV_SOURCE=process uses only the environment, whatever the files and the link say", async () => {
	const root = await copyFixture({
		...branch,
		GREETING: "Ana",
		FILE_ONLY: "x",
	});
	stubEnvironment({
		...otherBranch,
		GREETING: "Ben",
		NEON_ENV_SOURCE: "process",
	});
	const { lines, logger } = collectLogs();
	const { client, origin } = await startApp(root, { customLogger: logger });
	expect(await json(`${client.functionUrl("api")}/environment`)).toEqual({
		branch: otherBranch.NEON_BRANCH_ID,
		database: otherBranch.DATABASE_URL,
		greeting: "hello, Ben",
		origin,
		ports: expect.any(String),
	});
	expect(lines.join("\n")).toContain("use branch other (br-other-1) from");
});

test("NEON_ENV_SOURCE=process never fills a gap from a dotenv file", async () => {
	const root = await copyFixture();
	const { DATABASE_URL, NEON_BRANCH_ID, ...rest } = otherBranch;
	stubEnvironment({ ...rest, GREETING: "Ben", NEON_ENV_SOURCE: "process" });
	const failure = await start(root).catch(String);
	expect(failure).toContain(
		"the environment does not set DATABASE_URL, NEON_BRANCH_ID.",
	);
	expect(failure).not.toMatch(/secret|pass/);

	// `neon.ts` requires GREETING, and `.env.local` has it.
	stubEnvironment({ DATABASE_URL, NEON_BRANCH_ID, GREETING: "" });
	await expect(start(root)).rejects.toThrow(
		'the environment has no value for "GREETING" of the Function "api" in neon.ts.',
	);
});

test("NEON_ENV_SOURCE=process never points to the setup command", async () => {
	const setupCommand = "npm run setup";
	const root = await copyFixture({});
	const { DATABASE_URL, ...rest } = otherBranch;
	stubEnvironment({ ...rest, GREETING: "Ben", NEON_ENV_SOURCE: "process" });
	const missing = await start(root, { setupCommand }).catch(String);
	expect(missing).toContain("the environment does not set DATABASE_URL.");
	expect(missing).not.toMatch(/setup|env pull/);

	stubEnvironment({ DATABASE_URL, GREETING: "" });
	const required = await start(root, { setupCommand }).catch(String);
	expect(required).toContain('has no value for "GREETING"');
	expect(required).not.toMatch(/setup|env pull/);
});

test("without a dotenv file, variables of a branch that is not linked are refused unless NEON_ENV_SOURCE asks for them", async () => {
	const root = await copyFixture();
	await rm(join(root, ".env.local"));
	stubEnvironment({ ...otherBranch, GREETING: "Ben" });
	await expect(start(root)).rejects.toThrow(
		/in your environment belong to branch other, and the linked branch is dev.* set NEON_ENV_SOURCE=process/,
	);
	stubEnvironment({ NEON_ENV_SOURCE: "process" });
	await start(root);
});

test("NEON_ENV_SOURCE has one value, and only the environment can set it", async () => {
	const root = await copyFixture();
	stubEnvironment({ NEON_ENV_SOURCE: "1" });
	await expect(start(root)).rejects.toThrow('NEON_ENV_SOURCE is "1"');
	stubEnvironment({ NEON_ENV_SOURCE: "" });
	await start(root);

	const inFile = { ...branch, GREETING: "Ana", NEON_ENV_SOURCE: "process" };
	await writeDotenv(root, inFile);
	for (const NEON_ENV_SOURCE of ["", "process"]) {
		stubEnvironment({ NEON_ENV_SOURCE });
		await expect(start(root)).rejects.toThrow(
			/A dotenv file in .* sets NEON_ENV_SOURCE/,
		);
	}
});

test("a project without neon.ts does not start", async () => {
	const root = await copyFixture();
	await rm(join(root, "neon.ts"));
	await expect(start(root)).rejects.toThrow(`There is no neon.ts in ${root}`);
});

test("a variable that neon.ts requires stops startup when it is unset", async () => {
	const root = await copyFixture();
	await writeDotenv(root, branch);
	await expect(start(root)).rejects.toThrow(
		'"GREETING" for function "api" is required and unset',
	);
});
