import { execFileSync, spawn, spawnSync } from "node:child_process";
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
import { connect } from "node:http2";
import { createRequire } from "node:module";
import { createServer as createNetServer } from "node:net";
import { dirname, join } from "node:path";
import { text } from "node:stream/consumers";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";
import { type NeonOptions, neon } from "@neon/vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import react from "@vitejs/plugin-react";
import {
	createBuilder,
	createLogger,
	createServer,
	type InlineConfig,
} from "vite";
import { expect, onTestFinished, test, vi } from "vitest";

const branch = {
	DATABASE_URL: "postgres://user:pass@db.example.com/neondb?sslmode=require",
	DATABASE_URL_UNPOOLED: "postgres://user:pass@direct.example.com/neondb",
	NEON_BRANCH: "dev",
	NEON_BRANCH_ID: "br-cool-lab-a1b2c3d4",
	NEON_FUNCTION_HOST_SUFFIX: ".compute.c-2.us-east-2.aws.neon.tech",
};
const API = `https://${branch.NEON_BRANCH_ID}-api${branch.NEON_FUNCTION_HOST_SUFFIX}`;

const otherBranch = {
	DATABASE_URL: "postgres://user:pass@other.example.com/neondb",
	DATABASE_URL_UNPOOLED: "postgres://user:pass@other-direct.example.com/db",
	NEON_BRANCH: "other",
	NEON_BRANCH_ID: "br-other-1",
	NEON_FUNCTION_HOST_SUFFIX: branch.NEON_FUNCTION_HOST_SUFFIX,
};

const writeDotenv = (
	root: string,
	variables: Record<string, string>,
	name = ".env.local",
) =>
	writeFile(
		join(root, name),
		Object.entries(variables)
			.map(([key, value]) => `${key}="${value}"\n`)
			.join(""),
	);

const link = (root: string, name: string, projectId = "project-1") =>
	writeFile(join(root, ".neon"), JSON.stringify({ projectId, branch: name }));

async function copyFixture() {
	const root = await mkdtemp(join(import.meta.dirname, "tmp-"));
	onTestFinished(() =>
		rm(root, { force: true, maxRetries: 10, recursive: true }),
	);
	await cp(join(import.meta.dirname, "fixture"), root, { recursive: true });
	await writeDotenv(root, branch);
	await link(root, "dev");
	return root;
}

const viteConfig = (root: string, options?: NeonOptions): InlineConfig => ({
	cacheDir: join(root, "node_modules/.vite"),
	configFile: false,
	logLevel: "silent",
	plugins: [tanstackStart({ srcDirectory: "web" }), react(), neon(options)],
	root,
	// Vite would restart for the dotenv file of the fixture, which was written just now.
	server: { watch: null },
});

const build = async (
	root: string,
	config: InlineConfig = {},
	options?: NeonOptions,
) => {
	// Vitest sets another one.
	vi.stubEnv("NODE_ENV", "production");
	const builder = await createBuilder({
		...viteConfig(root, options),
		...config,
	});
	await builder.buildApp().finally(() => vi.unstubAllEnvs());
};

type Web = (request: Request) => Promise<Response>;

const importWeb = async (root: string): Promise<Web> =>
	(await import(pathToFileURL(join(root, "dist/web.mjs")).href)).default;

type Headers = Record<string, string>;
const open = async (
	web: Web,
	path: string,
	headers: Headers = {},
	method = "GET",
) => web(new Request(`https://app.example.com${path}`, { headers, method }));

async function listen(config: InlineConfig) {
	const server = await createServer(config);
	onTestFinished(() => server.close());
	await server.listen();
	const url = server.resolvedUrls?.local[0];
	if (url === undefined) throw new Error("Vite is not listening");
	return new URL(url).origin;
}

async function startApp(root: string, options?: NeonOptions) {
	const origin = await listen(viteConfig(root, options));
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

test("a page with an error or a hole is never kept, whatever its route says", async () => {
	const root = await copyFixture();
	const kept = `headers: () => ({
	"cache-control": "public, max-age=60",
	"vercel-cdn-cache-control": "max-age=600",
})`;
	const pages = {
		whole: "component: () => <h1>Whole</h1>",
		gone: "loader: () => { throw notFound(); }",
		error: 'loader: () => { throw new Error("No answer"); }',
		hole: "component: () => <h1>{window.innerWidth}</h1>",
		late: "component: () => <Suspense><Late /></Suspense>",
	};
	for (const [name, option] of Object.entries(pages)) {
		await writeFile(
			join(root, `web/routes/kept.${name}.tsx`),
			`import { createFileRoute, notFound } from "@tanstack/react-router";
import { lazy, Suspense } from "react";
const Late = lazy(async () => {
	await new Promise((done) => setTimeout(done, 200));
	return { default: () => <h1>{window.innerWidth}</h1> };
});
export const Route = createFileRoute("/kept/${name}")({ ${option}, ${kept} });
export const unused = [Late, Suspense, notFound];
`,
		);
	}
	const errors = vi.spyOn(console, "error").mockImplementation(() => {});
	onTestFinished(() => errors.mockRestore());
	const answers = async (server: Web) => {
		const found: Record<string, unknown> = {};
		for (const name of Object.keys(pages)) {
			const page = await open(server, `/kept/${name}`, {
				...navigation,
				"user-agent": "Mozilla/5.0 Chrome/140.0",
			});
			expect(await page.text()).toContain("</html>");
			found[name] = [
				page.status,
				page.headers.get("cache-control"),
				page.headers.get("vercel-cdn-cache-control"),
			];
		}
		return found;
	};
	const expected = {
		whole: [200, "public, max-age=60", "max-age=600"],
		gone: [404, "no-store", null],
		error: [500, "no-store", null],
		hole: [200, "no-store", null],
		late: [200, "no-store", null],
	};
	await build(root);
	expect(await answers(await importWeb(root))).toEqual(expected);

	await removeWeb(root);
	await build(root, {}, { anonymousPages: true });
	expect(await answers(await importServer(root))).toEqual(expected);
});

test("on the server, call tries a read again when Neon has too many requests", async () => {
	const root = await copyFixture();
	const api = join(root, "shared/api.ts");
	const source = await readFile(api, "utf8");
	await writeFile(
		api,
		source.replace(
			"HttpApiEndpoint.get(",
			`HttpApiEndpoint.post("visit", "/api/visits"),
		HttpApiEndpoint.get(`,
		),
	);
	await writeFile(
		join(root, "web/routes/visits.tsx"),
		`import { call } from "@neon/vite/client";
import { createFileRoute } from "@tanstack/react-router";
export const Route = createFileRoute("/visits")({ loader: () => call("notes.visit") });
`,
	);
	await build(root);
	const web = await importWeb(root);
	const errors = vi.spyOn(console, "error").mockImplementation(() => {});
	onTestFinished(() => errors.mockRestore());
	const refusals: number[] = [];
	const received: number[] = [];
	const { fetch } = globalThis;
	onTestFinished(() => {
		globalThis.fetch = fetch;
	});
	globalThis.fetch = async () => {
		received.push(performance.now());
		const status = refusals.shift();
		return status === undefined
			? Response.json({ title: "Note 1", cookie: "none" })
			: new Response("refused", { status });
	};
	const openPage = async (path: string, ...statuses: number[]) => {
		refusals.splice(0, refusals.length, ...statuses);
		received.length = 0;
		const { status } = await open(web, path, navigation);
		return { status, tries: received.length };
	};
	const openNote = (...statuses: number[]) =>
		openPage("/notes/1", ...statuses);
	expect(await openNote(429, 429)).toEqual({ status: 200, tries: 3 });
	const [first = 0, second = 0, third = 0] = received;
	expect(second - first).toBeGreaterThan(140);
	expect(third - second).toBeGreaterThan(440);
	expect(await openNote(429, 429, 429)).toEqual({ status: 500, tries: 3 });
	expect(await openNote(503)).toEqual({ status: 500, tries: 1 });
	// The endpoint can have answered 429 itself, after it wrote something.
	expect(await openPage("/visits", 429)).toEqual({ status: 500, tries: 1 });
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

/** Another host serves the pages. */
async function removeWeb(root: string) {
	const config = join(root, "neon.ts");
	const source = await readFile(config, "utf8");
	await writeFile(config, source.replace(/^\s*web: .*\n/m, ""));
}

/** What a host runs. */
const importServer = async (root: string): Promise<Web> => {
	const file = pathToFileURL(join(root, "dist/server/server.js")).href;
	const { default: server } = await import(file);
	return (request) => server.fetch(request);
};

const signedIn = {
	...navigation,
	"accept-language": "de",
	authorization: "Bearer ana",
	cookie: "session=ana",
};

test("a page with a Function web renders without the session of the visitor", async () => {
	const root = await copyFixture();
	const expected = expect.stringContaining("Sent: accept-language<");
	// Cookies of localhost reach every port.
	const dev = await startApp(root);
	expect((await dev("/visitor", signedIn)).body).toEqual(expected);
	// A proxy in front of both Functions sends the cookie to web too.
	await build(root);
	const page = await open(await importWeb(root), "/visitor", signedIn);
	expect(await page.text()).toEqual(expected);
});

test("with anonymousPages, another host renders without it too", async () => {
	const options = { anonymousPages: true };
	const root = await copyFixture();
	await removeWeb(root);
	await writeFile(
		join(root, "web/server.ts"),
		`import handler, { createServerEntry } from "@tanstack/react-start/server-entry";
export default createServerEntry({
	async fetch(request: Request) {
		const response = await handler.fetch(request);
		response.headers.set("x-entry", "own");
		return response;
	},
});
`,
	);
	const errors = vi.spyOn(console, "error").mockImplementation(() => {});
	onTestFinished(() => errors.mockRestore());
	const broken = join(root, "web/routes/broken.tsx");
	await writeFile(
		broken,
		`import { createFileRoute } from "@tanstack/react-router";
export const Route = createFileRoute("/broken")({ component: () => <h1>{window.innerWidth}</h1> });
`,
	);
	const dev = await startApp(root, options);
	expect(await dev("/broken")).toMatchObject({
		status: 500,
		body: expect.stringContaining("window is not defined.</p>"),
	});
	const expected = expect.stringContaining("Sent: accept-language<");
	expect((await dev("/visitor", signedIn)).body).toEqual(expected);
	await build(root, {}, options);
	const page = await open(await importServer(root), "/visitor", signedIn);
	expect(page.headers.get("x-entry")).toBe("own");
	expect(await page.text()).toEqual(expected);

	// A server that starts with another module would skip the removal.
	await writeFile(
		join(root, "web/other.ts"),
		'export { default } from "@tanstack/react-start/server-entry";\n',
	);
	const input = join(root, "web/other.ts");
	const environments = { ssr: { build: { rolldownOptions: { input } } } };
	await expect(build(root, { environments }, options)).rejects.toThrow(
		"does not start with the server entry of TanStack Start",
	);

	const route = join(root, "web/routes/extra.tsx");
	await writeFile(
		route,
		`import { createFileRoute } from "@tanstack/react-router";
export const Route = createFileRoute("/extra")({
	server: { handlers: { GET: () => new Response() } },
});
`,
	);
	await expect(build(root, {}, options)).rejects.toThrow(
		"web/routes/extra.tsx has a server route",
	);
	await writeFile(
		route,
		`import { createFileRoute } from "@tanstack/react-router";
const wide = window.innerWidth > 600;
export const Route = createFileRoute("/extra")({ loader: () => wide });
`,
	);
	await expect(build(root, {}, options)).rejects.toThrow(
		"web/routes/extra.tsx:2:14 fails on the server",
	);
});

test("on another host, server functions work, and the server calls api on Neon", async () => {
	const root = await copyFixture();
	await removeWeb(root);
	await writeFile(
		join(root, "web/routes/extra.tsx"),
		`import { createFileRoute } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
const hello = createServerFn().handler(() => "hello");
export const Route = createFileRoute("/extra")({ loader: () => hello() });
`,
	);
	const lines: string[] = [];
	const customLogger = createLogger("silent");
	customLogger.info = (line) => void lines.push(line);
	await build(root, { customLogger });
	expect(lines.filter((line) => line.includes("anonymousPages"))).toEqual([
		expect.stringContaining("gets the session cookie of `api`"),
	]);
	expect(await readdir(join(root, "dist"))).toEqual(["client", "server"]);
	expect(await scripts(root, "server")).toContain(API);
	expect(await scripts(root, "client")).not.toContain(API);
	const page = await open(await importServer(root), "/visitor", signedIn);
	expect(await page.text()).toContain(
		"Sent: accept-language,authorization,cookie<",
	);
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
		page.replace(/\{ component.*\}/, written);
	for (const code of [
		withServer(handlers),
		withServer("server: { middleware: [], handlers() { return {}; } }"),
		withServer(
			"server: { handlers: ({ createHandlers }) => createHandlers({ GET: () => new Response() }) }",
		),
		options(`{ ${handlers} } satisfies object`),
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

	// The deployed Function can have a variable that the build doesn't.
	await writeFile(
		join(root, "web/wide.ts"),
		'if (!process.env.LABEL) throw new Error("No LABEL");\nexport const wide = 1;\n',
	);
	await build(root);
	const dist = join(root, "dist/server");
	expect(await readdir(dist)).toContain("server.js.map");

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
	await writeFile(
		join(root, "web/routes/late.tsx"),
		`import { createFileRoute } from "@tanstack/react-router";
import { Suspense } from "react";
const Width = () => <b>{window.innerWidth}</b>;
export const Route = createFileRoute("/late")({
	component: () => <main><p>{"text ".repeat(6000)}</p><Suspense><Width /></Suspense></main>,
});
`,
	);
	const errors = vi.spyOn(console, "error").mockImplementation(() => {});
	onTestFinished(() => errors.mockRestore());
	const dev = await startApp(root);

	const curl = { accept: "*/*" };
	const browser = await dev("/browser", curl);
	expect(browser.status).toBe(500);
	expect(browser.body).toContain(
		"<p>The server could not render this page: window is not defined.</p>",
	);
	const misplaced = await dev("/misplaced", curl);
	expect(misplaced.status).toBe(500);
	expect(misplaced.body).toContain(
		"Only a page below the route /users/$name has its data",
	);
	// The failure can be far into the page.
	const late = await dev("/late", curl);
	expect(late.status).toBe(500);
	expect(late.body).toContain("window is not defined.</p>");
	// A browser gets the page as React sends it.
	expect((await dev("/browser", navigation)).status).toBe(200);
	const fine = await dev("/long", curl);
	expect(fine.status).toBe(200);
	expect(fine.body).toContain(`<h1>${long}</h1>`);
});

test("over HTTPS, the dev server renders the same pages", async () => {
	const root = await copyFixture();
	await writeFile(
		join(root, "web/routes/browser.tsx"),
		`import { createFileRoute } from "@tanstack/react-router";
export const Route = createFileRoute("/browser")({
	component: () => <h1>{window.innerWidth}</h1>,
	headers: () => ({ "x-page": "browser" }),
});
`,
	);
	const [key, cert] = [join(root, "key.pem"), join(root, "cert.pem")];
	execFileSync(
		"openssl",
		`req -x509 -newkey rsa:2048 -keyout ${key} -out ${cert} -subj /CN=localhost -days 1 -nodes`.split(
			" ",
		),
		{ stdio: "ignore" },
	);
	const errors = vi.spyOn(console, "error").mockImplementation(() => {});
	onTestFinished(() => errors.mockRestore());
	const https = { key, cert };
	const origin = await listen({ ...viteConfig(root), server: { https } });
	const client = connect(origin, { ca: await readFile(cert) });
	onTestFinished(() => client.close());
	const get = async (path: string, headers: Headers = {}) => {
		const stream = client.request({ ":path": path, ...headers });
		const [[head], body] = await Promise.all([
			once(stream, "response"),
			text(stream),
		]);
		return { head, body };
	};

	const notes = await get("/notes/1", signedIn);
	expect(notes.body).toContain("Note 1, cookie: none");
	const visitor = await get("/visitor", signedIn);
	expect(visitor.body).toContain("Sent: accept-language<");
	const failed = await get("/browser");
	expect(failed.head).toMatchObject({ ":status": 500, "x-page": "browser" });
	expect(failed.body).toContain("window is not defined.</p>");
});

/** An app whose Function, page and test all tell which variables they have. */
async function copyEnvironmentFixture() {
	const root = await copyFixture();
	const files = {
		"vite.config.ts": `import { neon } from "@neon/vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import react from "@vitejs/plugin-react";
import { loadEnv } from "vite";
const inConfig = loadEnv("production", import.meta.dirname, "NEON_").NEON_BRANCH;
export default {
	define: { "globalThis.inConfig": JSON.stringify(inConfig) },
	plugins: [tanstackStart({ srcDirectory: "web" }), react(), neon()],
	test: { include: ["verify.test.ts"], env: loadEnv("test", import.meta.dirname, "") },
};
`,
		"functions/api.ts": `export default { fetch: () => Response.json({ database: process.env.DATABASE_URL, own: process.env.OWN }) };
`,
		"web/routes/environment.tsx": `import { createFileRoute } from "@tanstack/react-router";
export const Route = createFileRoute("/environment")({
	component: () => <h1>{\`\${globalThis.inConfig} \${globalThis.process?.env.OWN}\`}</h1>,
});
`,
		"verify.test.ts": `import { test } from "vitest";
test("writes", () => console.log("the test uses", process.env.DATABASE_URL));
`,
	};
	for (const [name, content] of Object.entries(files)) {
		await writeFile(join(root, name), content);
	}
	// Another dev server on this computer could take the usual port during a restart.
	const free = createNetServer().listen(0, "127.0.0.1");
	await once(free, "listening");
	const address = free.address();
	const port = typeof address === "object" ? address?.port : undefined;
	await promisify(free.close.bind(free))();
	const config = join(root, "neon.ts");
	await writeFile(
		config,
		(await readFile(config, "utf8")).replace(
			'source: "functions/api.ts"',
			`source: "functions/api.ts", dev: { port: ${port} }`,
		),
	);
	return root;
}

const binary = (name: "vite" | "vitest", path: string) =>
	join(
		dirname(createRequire(import.meta.url).resolve(`${name}/package.json`)),
		path,
	);

/** What a shell exports, without what Start copied into the environment of these tests. */
const shell = (variables: Record<string, string>) => {
	const { PATH, HOME } = process.env;
	return { PATH, HOME, NO_COLOR: "1", ...variables };
};

function run(
	root: string,
	args: string[],
	variables: Record<string, string> = {},
) {
	const { stdout, stderr } = spawnSync(process.execPath, args, {
		cwd: root,
		encoding: "utf8",
		env: shell(variables),
	});
	return stdout + stderr;
}

/** Runs `vite` as `npm run dev` does, from a shell that exported `variables`. */
async function runDev(root: string, variables: Record<string, string> = {}) {
	const child = spawn(
		process.execPath,
		[binary("vite", "bin/vite.js"), "--port", "0"],
		{ cwd: root, env: shell(variables) },
	);
	onTestFinished(async () => {
		if (child.exitCode !== null) return;
		child.kill();
		await once(child, "exit");
	});
	let output = "";
	for (const stream of [child.stdout, child.stderr]) {
		stream.on("data", (data: Buffer) => {
			output += data.toString();
		});
	}
	await vi.waitFor(() => {
		if (child.exitCode === null) expect(output).toContain("api is on");
	}, patiently);
	const url = (pattern: RegExp) => pattern.exec(output)?.[1] ?? "";
	return {
		apiPort: () => Number(new URL(url(/api is on (\S+)/)).port),
		output: () => output,
		readApi: async (): Promise<unknown> =>
			(await fetch(url(/api is on (\S+)/))).json(),
		readPage: async () => {
			const page = new URL("/environment", url(/Local: +(\S+)/));
			return /<h1>(.*?)<\/h1>/.exec(
				await (await fetch(page)).text(),
			)?.[1];
		},
	};
}

const patiently = { timeout: 15_000, interval: 100 };

test("a running dev server moves to the branch that is checked out, and never answers from the old one", async () => {
	const root = await copyEnvironmentFixture();
	await writeDotenv(root, { ...branch, OWN: "first" });
	const { apiPort, output, readApi, readPage } = await runDev(root);
	expect(await readApi()).toEqual({
		database: branch.DATABASE_URL,
		own: "first",
	});
	expect(await readPage()).toBe("dev first");

	// `neon checkout` links the branch before the variables are there.
	await link(root, "other");
	await vi.waitFor(async () => {
		await expect(readApi()).rejects.toThrow();
	}, patiently);
	await vi.waitFor(() => {
		expect(output()).toContain("belong to branch dev");
		expect(output()).toContain("The Functions are stopped");
	}, patiently);

	// Another app must not get the requests of a page that is still open.
	const other = createNetServer().listen(apiPort(), "127.0.0.1");
	const [error] = await once(other, "error");
	expect(error).toMatchObject({ code: "EADDRINUSE" });

	// Back to the branch that the server was started with, whose variables are still there.
	await link(root, "dev");
	await vi.waitFor(async () => {
		expect(await readApi()).toMatchObject({ own: "first" });
	}, patiently);

	await link(root, "other");
	await writeDotenv(root, { ...otherBranch, OWN: "second" });
	await vi.waitFor(async () => {
		expect(await readApi()).toEqual({
			database: otherBranch.DATABASE_URL,
			own: "second",
		});
		expect(await readPage()).toBe("other second");
	}, patiently);

	// Back, with both files at once.
	await Promise.all([
		link(root, "dev"),
		writeDotenv(root, { ...branch, OWN: "third" }),
	]);
	await vi.waitFor(async () => {
		expect(await readApi()).toEqual({
			database: branch.DATABASE_URL,
			own: "third",
		});
	}, patiently);
	expect(output()).not.toContain("environment overrides");
});

test("a checkout stops the old branch at once, and one during the restart isn't lost", async () => {
	const root = await copyEnvironmentFixture();
	const config = join(root, "neon.ts");
	const { output, readApi, readPage } = await runDev(root);
	const slow = `await new Promise((done) => setTimeout(done, 3000));\n${await readFile(config, "utf8")}`;
	await writeFile(config, slow);
	await vi.waitFor(async () => {
		expect(output()).toContain("server restarted");
		expect(await readApi()).toMatchObject({
			database: branch.DATABASE_URL,
		});
	}, patiently);

	await writeDotenv(root, otherBranch);
	await link(root, "other");
	await vi.waitFor(() => expect(readApi()).rejects.toThrow(), {
		timeout: 1500,
		interval: 50,
	});
	// The new server has read the files by now, and still evaluates neon.ts.
	await new Promise((done) => setTimeout(done, 1000));
	const third = { ...otherBranch, NEON_BRANCH: "third", OWN: "third" };
	await writeDotenv(root, third);
	await link(root, "third");
	await vi.waitFor(async () => {
		expect(await readApi()).toMatchObject({ own: "third" });
		expect(await readPage()).toBe("third third");
	}, patiently);

	// The same, but the last branch can't start. Then none may answer.
	await writeDotenv(root, branch);
	await link(root, "dev");
	await new Promise((done) => setTimeout(done, 1500));
	await link(root, "fourth");
	await vi.waitFor(() => {
		expect(output()).toContain("the linked branch is fourth");
		expect(output()).toContain("The Functions are stopped");
	}, patiently);
	for (let i = 0; i < 10; i++) {
		await expect(readApi()).rejects.toThrow();
		await new Promise((done) => setTimeout(done, 100));
	}
	await link(root, "dev");
	await vi.waitFor(async () => {
		expect(await readApi()).toMatchObject({
			database: branch.DATABASE_URL,
		});
	}, patiently);
}, 60_000);

/** Makes `neon.ts` take a while, and returns how to wait until it is being evaluated. */
async function slowDown(root: string) {
	const config = join(root, "neon.ts");
	const marker = join(root, "evaluating");
	await writeFile(
		config,
		`import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(marker)}, "");
await new Promise((done) => setTimeout(done, 3000));
${await readFile(config, "utf8")}`,
	);
	return () => vi.waitFor(() => readFile(marker), patiently);
}

test("a checkout while neon.ts is evaluated for another change stops the old branch at once", async () => {
	const root = await copyEnvironmentFixture();
	const { readApi } = await runDev(root);
	expect(await readApi()).toEqual({ database: branch.DATABASE_URL });
	const isEvaluated = await slowDown(root);
	await isEvaluated();
	await writeDotenv(root, otherBranch);
	await link(root, "other");
	await vi.waitFor(() => expect(readApi()).rejects.toThrow(), {
		timeout: 1500,
		interval: 50,
	});
	await vi.waitFor(async () => {
		expect(await readApi()).toEqual({ database: otherBranch.DATABASE_URL });
	}, patiently);
}, 30_000);

test("a checkout while the dev server starts isn't missed", async () => {
	const root = await copyEnvironmentFixture();
	const isEvaluated = await slowDown(root);
	const starting = runDev(root);
	await isEvaluated();
	await writeDotenv(root, otherBranch);
	await link(root, "other");
	const { readApi } = await starting;
	await vi.waitFor(async () => {
		expect(await readApi()).toEqual({ database: otherBranch.DATABASE_URL });
	}, patiently);
}, 30_000);

test("a checkout of another project needs its variables, also when the branch has the same name", async () => {
	const root = await copyEnvironmentFixture();
	const { output, readApi } = await runDev(root);
	expect(await readApi()).toEqual({ database: branch.DATABASE_URL });
	await link(root, "dev", "project-2");
	await vi.waitFor(() => {
		expect(output()).toContain("belong to the project that was linked");
		expect(output()).toContain("The Functions are stopped");
	}, patiently);
	await expect(readApi()).rejects.toThrow();
	await writeDotenv(root, { ...otherBranch, NEON_BRANCH: "dev" });
	await vi.waitFor(async () => {
		expect(await readApi()).toEqual({ database: otherBranch.DATABASE_URL });
	}, patiently);
}, 30_000);

test("the same when only the shell has the variables", async () => {
	const root = await copyEnvironmentFixture();
	await rm(join(root, ".env.local"));
	const { output, readApi } = await runDev(root, branch);
	expect(await readApi()).toEqual({ database: branch.DATABASE_URL });
	await link(root, "dev", "project-2");
	await vi.waitFor(() => {
		expect(output()).toContain("belong to the project that was linked");
		expect(output()).toContain("The Functions are stopped");
	}, patiently);
	await expect(readApi()).rejects.toThrow();
}, 30_000);

test("a variable that the shell exported still stops a branch switch", async () => {
	const root = await copyEnvironmentFixture();
	const { DATABASE_URL } = branch;
	const { output, readApi } = await runDev(root, { DATABASE_URL });
	await link(root, "other");
	await writeDotenv(root, otherBranch);
	await vi.waitFor(async () => {
		expect(output()).toContain("Your environment overrides DATABASE_URL");
		await expect(readApi()).rejects.toThrow();
	}, patiently);
});

test("a dotenv file that breaks a restart leaves the server as it was", async () => {
	const root = await copyEnvironmentFixture();
	await writeDotenv(root, { ...branch, OWN: "first" });
	const { output, readApi, readPage } = await runDev(root);
	await writeDotenv(root, { OWN: "second" });
	await vi.waitFor(() => {
		expect(output()).toContain("server restart failed");
	}, patiently);
	expect(await readApi()).toEqual({
		database: branch.DATABASE_URL,
		own: "first",
	});
	expect(await readPage()).toBe("dev first");
});

test("NEON_ENV_SOURCE=process names what Start would fill in from a dotenv file", async () => {
	const root = await copyEnvironmentFixture();
	const { DATABASE_URL, ...rest } = otherBranch;
	const variables = { ...rest, NEON_ENV_SOURCE: "process" };
	const missing = await runDev(root, variables);
	expect(missing.output()).toContain(
		"the environment does not set DATABASE_URL.",
	);

	const { readApi } = await runDev(root, { ...variables, DATABASE_URL });
	expect(await readApi()).toEqual({ database: DATABASE_URL });

	const { NEON_BRANCH_ID: _, ...incomplete } = variables;
	expect(
		run(root, [binary("vite", "bin/vite.js"), "build"], incomplete),
	).toContain("the environment does not set NEON_BRANCH_ID.");

	const config = join(root, "neon.ts");
	const source = await readFile(config, "utf8");
	await writeFile(
		config,
		source.replace(
			"defineConfig({",
			"defineConfig({ branch: ({ name }) => ({ functions: { web: { customDomains: [name + '.example.com'] } } }),",
		),
	);
	const { NEON_BRANCH: __, ...unnamed } = { ...variables, DATABASE_URL };
	expect(
		run(root, [binary("vite", "bin/vite.js"), "build"], unnamed),
	).toContain("Set NEON_BRANCH to the name of the branch");
});

test("a second app in the same process is refused when its branch is another one", async () => {
	const first = await startApp(await copyFixture());
	const root = await copyFixture();
	await writeDotenv(root, otherBranch);
	await link(root, "other");
	const isEvaluated = await slowDown(root);
	const refused = expect(createServer(viteConfig(root))).rejects.toThrow(
		"from another app that this process serves",
	);
	await isEvaluated();
	expect(process.env.DATABASE_URL).toBe(branch.DATABASE_URL);
	await refused;

	// Nor does a build change what the pages of the first one read.
	await rm(join(root, "evaluating"));
	const built = expect(
		createBuilder(viteConfig(root)).then((builder) => builder.buildApp()),
	).rejects.toThrow("from another app that this process serves");
	await isEvaluated();
	expect(process.env.DATABASE_URL).toBe(branch.DATABASE_URL);
	await built;
	expect((await first("/")).status).toBe(200);
	expect(process.env.DATABASE_URL).toBe(branch.DATABASE_URL);

	// Nor can it switch later, while the other one uses the old branch.
	const second = await copyFixture();
	const lines: string[] = [];
	const customLogger = {
		...createLogger("info"),
		info: () => {},
		error: (message: string) => void lines.push(message),
	};
	await listen({ ...viteConfig(second), customLogger, server: {} });
	await writeDotenv(second, otherBranch);
	await link(second, "other");
	await vi.waitFor(() => {
		expect(lines.join("\n")).toContain("The Functions are stopped");
	}, patiently);
	expect(process.env.DATABASE_URL).toBe(branch.DATABASE_URL);
});

test("tests never run on two branches, and can have a database of their own", async () => {
	const root = await copyEnvironmentFixture();
	const verify = (variables?: Record<string, string>) =>
		run(root, [binary("vitest", "vitest.mjs"), "run"], variables);
	expect(verify()).toContain(`the test uses ${branch.DATABASE_URL}`);

	const { NEON_BRANCH_ID, DATABASE_URL } = otherBranch;
	const mixed = verify({ NEON_BRANCH_ID });
	expect(mixed).not.toContain("the test uses");
	expect(mixed).toContain("environment overrides NEON_BRANCH_ID");
	expect(verify({ NEON_BRANCH_ID, NEON_ENV_SOURCE: "process" })).toContain(
		"the environment does not set DATABASE_URL,",
	);

	// Vite replaces the name, so the value differs from the text of the file.
	await writeDotenv(root, {
		...branch,
		DEV_DATABASE: branch.DATABASE_URL,
		DATABASE_URL: "$DEV_DATABASE",
	});
	const { DATABASE_URL: _, ...incomplete } = otherBranch;
	const filled = verify({ ...incomplete, NEON_ENV_SOURCE: "process" });
	expect(filled).not.toContain("the test uses");
	expect(filled).toContain("the environment does not set DATABASE_URL.");

	await writeDotenv(root, {
		...branch,
		OTHER_DATABASE: DATABASE_URL,
		DATABASE_URL: "$OTHER_DATABASE",
	});
	const replaced = verify();
	expect(replaced).not.toContain("the test uses");
	expect(replaced).toContain("would use another value of DATABASE_URL");

	await writeDotenv(root, branch);
	await writeDotenv(root, { DATABASE_URL }, ".env.test.local");
	expect(verify()).toContain(`the test uses ${DATABASE_URL}`);
});

test("a Function gets the values of .env.local as they are, and no other dotenv file", async () => {
	const root = await copyEnvironmentFixture();
	await writeDotenv(root, { ...branch, OWN: "a$b" });
	await writeDotenv(root, { OWN: "other" }, ".env.development");
	const { readApi } = await runDev(root);
	expect(await readApi()).toEqual({
		database: branch.DATABASE_URL,
		own: "a$b",
	});

	const { DATABASE_URL } = otherBranch;
	await writeDotenv(root, { DATABASE_URL }, ".env.development");
	expect((await runDev(root)).output()).toContain(
		"would use another value of DATABASE_URL than the Functions",
	);
});
