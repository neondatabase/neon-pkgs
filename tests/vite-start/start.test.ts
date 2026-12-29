import { once } from "node:events";
import {
	cp,
	mkdtemp,
	readdir,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { type IncomingMessage, request } from "node:http";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { neon } from "@neon/vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import react from "@vitejs/plugin-react";
import { createBuilder, createServer, type InlineConfig } from "vite";
import { expect, onTestFinished, test, vi } from "vitest";

const branch = {
	DATABASE_URL: "postgres://user:pass@db.example.com/neondb?sslmode=require",
	DATABASE_URL_UNPOOLED: "postgres://user:pass@direct.example.com/neondb",
	NEON_BRANCH: "dev",
	NEON_BRANCH_ID: "br-cool-lab-a1b2c3d4",
	NEON_FUNCTION_HOST_SUFFIX: ".compute.c-2.us-east-2.aws.neon.tech",
};
const API = `https://${branch.NEON_BRANCH_ID}-api${branch.NEON_FUNCTION_HOST_SUFFIX}`;

async function copyFixture() {
	const root = await mkdtemp(join(import.meta.dirname, "tmp-"));
	onTestFinished(() =>
		rm(root, { force: true, maxRetries: 10, recursive: true }),
	);
	await cp(join(import.meta.dirname, "fixture"), root, { recursive: true });
	const variables = Object.entries(branch).map(
		(pair) => `${pair[0]}="${pair[1]}"`,
	);
	await writeFile(join(root, ".env.local"), variables.join("\n"));
	await writeFile(
		join(root, ".neon"),
		JSON.stringify({ projectId: "project-1", branch: "dev" }),
	);
	return root;
}

const viteConfig = (root: string): InlineConfig => ({
	cacheDir: join(root, "node_modules/.vite"),
	configFile: false,
	logLevel: "silent",
	plugins: [tanstackStart({ srcDirectory: "web" }), react(), neon()],
	root,
});

const build = async (root: string, config: InlineConfig = {}) => {
	// Vitest sets another one.
	vi.stubEnv("NODE_ENV", "production");
	const builder = await createBuilder({ ...viteConfig(root), ...config });
	await builder.buildApp().finally(() => vi.unstubAllEnvs());
};

type Web = (request: Request) => Promise<Response>;

const importWeb = async (root: string): Promise<Web> =>
	(await import(pathToFileURL(join(root, "dist/web.mjs")).href)).default;

type Headers = Record<string, string>;
const open = (web: Web, path: string, headers: Headers = {}, method = "GET") =>
	web(new Request(`https://app.example.com${path}`, { headers, method }));

async function startApp(root: string) {
	const server = await createServer(viteConfig(root));
	onTestFinished(() => server.close());
	await server.listen();
	const url = server.resolvedUrls?.local[0];
	if (url === undefined) throw new Error("Vite is not listening");
	const { origin } = new URL(url);
	return async (path: string, headers: Headers = {}, method = "GET") => {
		// `fetch` always sends `Accept`.
		const sent = request(`${origin}${path}`, {
			agent: false,
			headers,
			method,
		}).end();
		const [response]: IncomingMessage[] = await once(sent, "response");
		if (!response) throw new Error("No response");
		return { status: response.statusCode, body: await text(response) };
	};
}

/** The JavaScript of one side of the build. */
async function scripts(root: string, side: "client" | "server") {
	const directory = join(root, "dist", side);
	const names = await readdir(directory, { recursive: true });
	const files = names.filter((name) => name.endsWith(".js"));
	const contents = await Promise.all(
		files.map((name) => readFile(join(directory, name), "utf8")),
	);
	return contents.join("\n");
}

const navigation = {
	accept: "text/html,application/xhtml+xml,*/*;q=0.8",
	"sec-fetch-dest": "document",
};
const any = { accept: "*/*" };
const script = { accept: "*/*", "sec-fetch-dest": "script" };

const requests: [path: string, headers: Headers, answer: string | 404][] = [
	["/", navigation, "Start page"],
	["/", any, "Start page"],
	["/", {}, "Start page"],
	["/", { accept: "application/json" }, "Start page"],
	["/users/ana", navigation, "User ana"],
	["/users/ana", any, "User ana"],
	["/users/ana", {}, "User ana"],
	["/users/ana", { accept: "application/json" }, 404],
	["/users/ana", script, 404],
	["/robots.txt", any, "User-agent"],

	// A page that is open during a deploy asks for files that are gone.
	["/assets/old.js", script, 404],
	["/assets/old.js", navigation, 404],
	["/favicon.ico", any, 404],

	// A route can end like a file.
	["/users/ana.smith", navigation, "User ana.smith"],
	["/users/ana.smith", any, "User ana.smith"],
	["/users/ana.smith", script, 404],
];

test("the web Function and the dev server render the same pages", async () => {
	const root = await copyFixture();
	await build(root);
	const web = await importWeb(root);
	const dev = await startApp(root);
	const summary = (status: number | undefined, body: string) =>
		status === 200
			? (/<h1>(.*?)<\/h1>/.exec(body)?.[1] ?? body.split(":")[0])
			: status;

	const answers = [];
	for (const [path, headers] of requests) {
		const deployed = await open(web, path, headers);
		const local = await dev(path, headers);
		answers.push([
			path,
			headers,
			summary(deployed.status, await deployed.text()),
			summary(local.status, local.body),
		]);
		const head = await open(web, path, headers, "HEAD");
		expect(head.status).toBe(deployed.status);
		if (head.ok) expect(await head.text()).toBe("");
	}
	expect(answers).toEqual(
		requests.map(([path, headers, answer]) => [
			path,
			headers,
			answer,
			answer,
		]),
	);

	// A path without a route is a page too.
	const missing = await open(web, "/nope", navigation);
	expect(missing.status).toBe(404);
	expect(await missing.text()).toContain("No such page");
	expect(await dev("/nope", navigation)).toMatchObject({
		status: 404,
		body: expect.stringContaining("No such page"),
	});
	for (const send of [
		async () => (await open(web, "/", {}, "POST")).status,
		async () => (await dev("/", {}, "POST")).status,
	]) {
		expect(await send()).toBe(405);
	}
});

test("a rendered page is compressed as it streams, and kept only when its route says so", async () => {
	const root = await copyFixture();
	await build(root);
	const web = await importWeb(root);

	const { headers } = await open(web, "/users/ana", navigation);
	expect(headers.get("cache-control")).toBe("no-store");
	expect(headers.get("vary")).toContain("accept, sec-fetch-dest");
	expect((await open(web, "/")).headers.get("cache-control")).toBe(
		"public, max-age=60",
	);

	const slow = await open(web, "/slow", {
		...navigation,
		"accept-encoding": "gzip",
		"user-agent": "Mozilla/5.0 Chrome/140.0",
	});
	expect(slow.headers.get("content-encoding")).toBe("gzip");
	const parts: { at: number; part: Uint8Array }[] = [];
	if (!slow.body) throw new Error("No body");
	for await (const part of slow.body) {
		parts.push({ at: performance.now(), part });
	}
	expect((parts.at(-1)?.at ?? 0) - (parts[0]?.at ?? 0)).toBeGreaterThan(500);
	const page = gunzipSync(Buffer.concat(parts.map(({ part }) => part)));
	expect(page.toString()).toContain("early content");
	expect(page.toString()).toContain("late content");
	const brotli = await open(web, "/", { "accept-encoding": "br" });
	expect(brotli.headers.get("content-encoding")).toBe("br");

	// `neon deploy` would add React for development to a server that imports it.
	const server = await scripts(root, "server");
	expect(server).not.toMatch(/from\s*["'](react|react-dom)/);
	expect(server).not.toContain("react-dom-server.node.development");
});

test("the files for browsers never include the server, and a failed page is not kept", async () => {
	const root = await copyFixture();
	await build(root, {
		environments: {
			client: { build: { outDir: "dist" } },
			ssr: {
				build: {
					rolldownOptions: {
						output: { entryFileNames: "entry/[name].js" },
					},
				},
			},
		},
	});
	const web = await importWeb(root);
	expect((await open(web, "/robots.txt")).status).toBe(200);
	const written = await readdir(join(root, "dist/server"), {
		recursive: true,
	});
	expect(written).toContain(join("entry", "server.js"));
	for (const name of written) {
		expect((await open(web, `/server/${name}`)).status).toBe(404);
	}

	const failed = await open(web, "/failed", navigation);
	expect(failed.status).toBe(500);
	expect(failed.headers.get("cache-control")).toBe("no-store");
});

test("call works in a loader on the server, without the cookies of the visitor", async () => {
	const root = await copyFixture();
	const dev = await startApp(root);
	const { body } = await dev("/notes/1", {
		...navigation,
		cookie: "session=ana",
	});
	expect(body).toContain("Note 1, cookie: none");
});

test("on another host, server functions work, and the server calls api on Neon", async () => {
	const root = await copyFixture();
	const config = join(root, "neon.ts");
	const source = await readFile(config, "utf8");
	await writeFile(config, source.replace(/^\s*web: .*\n/m, ""));
	await writeFile(
		join(root, "web/routes/extra.tsx"),
		`import { createFileRoute } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
const hello = createServerFn().handler(() => "hello");
export const Route = createFileRoute("/extra")({ loader: () => hello() });
`,
	);
	await build(root);
	expect(await readdir(join(root, "dist"))).toEqual(["client", "server"]);
	expect(await scripts(root, "server")).toContain(API);
	expect(await scripts(root, "client")).not.toContain(API);
});

test("with a Function web, the build and the dev server refuse endpoints of Start", async () => {
	const root = await copyFixture();
	const route = join(root, "web/routes/extra.tsx");
	const page = `import { createFileRoute } from "@tanstack/react-router";
export const Route = createFileRoute("/extra")({ component: () => <h1>Extra</h1> });
`;
	const withServer = (option: string) =>
		page.replace("component:", `${option}, component:`);
	const refused: [name: string, code: string][] = [
		`import { createServerFn as fn } from "@tanstack/react-start";
${page}export const hello = fn().handler(() => "hello");
`,
		`import * as start from "@tanstack/react-start";
${page}export const hello = start.createServerFn().handler(() => "hello");
`,
	].map((code) => ["a server function", code]);
	const handlers = "server: { handlers: { GET: () => new Response() } }";
	const options = (written: string) =>
		`const options = { ${handlers} };\n${page.replace(/\{ component.*\}/, written)}`;
	for (const code of [
		withServer(handlers),
		withServer("server: { handlers() { return {}; } }"),
		`const handlers = {}, server = { handlers };\n${withServer("server")}`,
		`const server = { handlers: {} };
${withServer("server, loader: () => { const server = 1; return server; }")}`,
		`function make() { return { handlers: {} }; }\n${withServer("server: make()")}`,
		`let server;\nserver = { handlers: {} };\n${withServer("server")}`,
		`const server: any = {};\nserver.handlers = {};\n${withServer("server")}`,
		`const { server } = { server: { handlers: {} } };\n${withServer("server")}`,
		options("options"),
		options("{ ...options }"),
		options(`{ ${handlers} } satisfies object`),
		options(`{ ${handlers} } as any`),
		options(`((all: object) => all)({ ${handlers} })`),
		withServer(handlers)
			.replace("{ createFileRoute }", "{ createFileRoute as route }")
			.replace("= createFileRoute(", "= route("),
	]) {
		refused.push(["a server route", code]);
	}
	for (const [name, code] of refused) {
		await writeFile(route, code);
		await expect(build(root)).rejects.toThrow(
			`web/routes/extra.tsx has ${name}`,
		);
	}
	const errors = vi.spyOn(console, "error").mockImplementation(() => {});
	onTestFinished(() => errors.mockRestore());
	const dev = await startApp(root);
	expect((await dev("/extra", navigation)).status).toBe(500);
	expect(errors.mock.calls.join()).toContain("extra.tsx has a server route");

	// Text and other objects are fine.
	await writeFile(
		route,
		`${withServer("server: { middleware: [] }")}// import { createServerFn } from "@tanstack/react-start";
export const text = \`import { createServerFn } from "@tanstack/react-start";\`;
export const mine = { server: "https://example.com", handlers: [] };
`,
	);
	await build(root);

	// So is a page whose data has that name.
	await writeFile(
		route,
		`const handlers = 2, region = "east";
const pick = (value: string) => value;
${page.replace("component:", "loader: () => ({ server: pick(region), count: handlers }), component:")}`,
	);
	await build(root);
});

test("the build stops at a module that would break every page", async () => {
	const root = await copyFixture();
	const route = join(root, "web/routes/extra.tsx");
	await writeFile(
		join(root, "web/wide.ts"),
		"export const label = 1;\n\nexport const wide = window.innerWidth > 600;\n",
	);
	await writeFile(
		route,
		`import { createFileRoute } from "@tanstack/react-router";
import { wide } from "../wide";
export const Route = createFileRoute("/extra")({ loader: () => wide });
`,
	);
	await expect(build(root)).rejects.toThrow(
		"web/wide.ts:3:21 fails on the server: ReferenceError: window is not defined. Every page loads it",
	);

	// In a component, only the first HTML of its own page is empty.
	await writeFile(
		route,
		`import { createFileRoute } from "@tanstack/react-router";
export const Route = createFileRoute("/extra")({ component: () => <h1>{window.innerWidth}</h1> });
`,
	);
	await build(root);
	expect((await open(await importWeb(root), "/", navigation)).status).toBe(
		200,
	);
});

test("in development, a page that the server can't render says why", async () => {
	const root = await copyFixture();
	const page = (name: string, component: string) =>
		writeFile(
			join(root, `web/routes/${name}.tsx`),
			`import { createFileRoute, getRouteApi } from "@tanstack/react-router";
export const Route = createFileRoute("/${name}")({ component: () => <h1>${component}</h1> });
`,
		);
	await page("browser", "{window.innerWidth}");
	await page("misplaced", '{getRouteApi("/users/$name").useLoaderData()}');
	// Longer than one part of the page, so a part ends within a character.
	const long = "\u00e4\u20ac".repeat(4000);
	await page("long", long);
	const errors = vi.spyOn(console, "error").mockImplementation(() => {});
	onTestFinished(() => errors.mockRestore());
	const dev = await startApp(root);

	const browser = await dev("/browser", navigation);
	expect(browser.status).toBe(500);
	expect(browser.body).toContain(
		"<p>The server could not render this page: window is not defined.</p>",
	);
	const misplaced = await dev("/misplaced", navigation);
	expect(misplaced.status).toBe(500);
	expect(misplaced.body).toContain(
		"Only a page below the route /users/$name has its data",
	);
	const fine = await dev("/long", navigation);
	expect(fine.status).toBe(200);
	expect(fine.body).toContain(`<h1>${long}</h1>`);
});
