import {
	cp,
	mkdir,
	readdir,
	readFile,
	rename,
	rm,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { neon } from "@neon/vite";
import { build } from "vite";
import { expect, onTestFinished, test, vi } from "vitest";
import { branch, copyFixture, viteConfig } from "./app";

const deployed = (slug: string) =>
	`https://${branch.NEON_BRANCH_ID}-${slug}${branch.NEON_FUNCTION_HOST_SUFFIX}`;

async function buildApp(root: string) {
	await build(viteConfig(root));
	const assets = join(root, "dist/assets");
	const names = await readdir(assets);
	const scripts = await Promise.all(
		names
			.filter((name) => name.endsWith(".js"))
			.map((name) => readFile(join(assets, name), "utf8")),
	);
	return { names, script: scripts.join("\n") };
}

const editConfig = async (root: string, from: RegExp | string, to: string) => {
	const path = join(root, "neon.ts");
	const source = await readFile(path, "utf8");
	await writeFile(path, source.replace(from, to));
};
/** Another host serves the pages then, and forwards only `/api/*`. */
async function removeWeb(root: string) {
	await editConfig(root, /^\s*web: .*\n/m, "");
	const path = join(root, "shared/api.ts");
	const source = await readFile(path, "utf8");
	await writeFile(path, source.replaceAll('", "/', '", "/api/'));
}

async function loadFrontend(root: string) {
	const module = await import(
		`${pathToFileURL(join(root, "dist/web.mjs"))}?${Date.now()}`
	);
	return (
		path: string,
		headers: Record<string, string> = {},
		method = "GET",
	) =>
		module.default(
			new Request(`https://app.example.com${path}`, { headers, method }),
		) as Response;
}

test("the browser bundle holds URLs and endpoint metadata, and neither Effect nor server code", async () => {
	const { script } = await buildApp(await copyFixture());
	expect(script).toContain(deployed("api"));
	expect(script).toContain("/projects/:id");
	expect(script).not.toMatch(/effect|Schema|hello|localhost|DATABASE_URL/);
	expect(script.length).toBeLessThan(6000);
});

test("a build refuses variables of a branch that is no longer linked", async () => {
	const root = await copyFixture();
	await writeFile(join(root, ".neon"), JSON.stringify({ branch: "other" }));
	await expect(buildApp(root)).rejects.toThrow(
		"belong to branch dev, and the linked branch is other",
	);
});

test("a build without variables names the setup command", async () => {
	const root = await copyFixture();
	await rm(join(root, ".env.local"));
	const plugins = [neon({ setupCommand: "npm run setup" })];
	await expect(build(viteConfig(root, { plugins }))).rejects.toThrow(
		"On your computer, run `neon link` and `npm run setup` in",
	);

	// The environment is meant to have them.
	vi.stubEnv("NEON_ENV_SOURCE", "process");
	onTestFinished(() => void vi.unstubAllEnvs());
	const failure = await build(viteConfig(root, { plugins })).catch(String);
	expect(failure).toContain(
		"the environment does not set NEON_BRANCH_ID, NEON_FUNCTION_HOST_SUFFIX.",
	);
	expect(failure).not.toContain("npm run setup");
});

test("the web Function serves pages, scripts, styles, images, fonts and public files", async () => {
	const root = await copyFixture();
	const { names } = await buildApp(root);
	const get = await loadFrontend(root);
	const html = { accept: "text/html,*/*" };

	const page = get("/", html);
	expect(page.headers.get("content-type")).toBe("text/html; charset=utf-8");
	expect(page.headers.get("cache-control")).toBe("no-cache");
	expect(await page.text()).toContain("<title>Fixture</title>");
	expect(await get("/projects/1", html).text()).toContain("<title>Fixture");

	const types = Object.fromEntries(
		names.map((name) => [
			name.split(".").at(-1),
			get(`/assets/${name}`).headers.get("content-type"),
		]),
	);
	expect(types).toEqual({
		css: "text/css; charset=utf-8",
		js: "text/javascript; charset=utf-8",
		svg: "image/svg+xml; charset=utf-8",
		woff2: "font/woff2",
	});
	const font = names.find((name) => name.endsWith(".woff2"));
	const response = get(`/assets/${font}`);
	expect(response.headers.get("cache-control")).toContain("immutable");
	expect(Buffer.from(await response.arrayBuffer())).toEqual(
		await readFile(join(root, "web/test.woff2")),
	);
	expect(await get("/robots.txt").text()).toBe("User-agent: *\n");
	expect(get("/robots.txt").headers.get("cache-control")).toBe("no-cache");

	expect(get("/missing.png", html).status).toBe(404);
	expect(get("/projects/1").status).toBe(404);
	expect(get("/__proto__").status).toBe(404);
	expect(get("/%", html).status).toBe(400);
	expect(get("/", html, "POST").status).toBe(405);
});

test("the web Function compresses, revalidates and answers HEAD", async () => {
	const root = await copyFixture();
	const { names, script } = await buildApp(root);
	const get = await loadFrontend(root);
	const path = `/assets/${names.find((name) => name.endsWith(".js"))}`;
	const plain = (body: Buffer) => body;

	const etags = new Set<string | null>();
	for (const [accepted, encoding, decode] of [
		["gzip, deflate, br, zstd", "br", brotliDecompressSync],
		["gzip;q=0.5, BR;q=1.0", "br", brotliDecompressSync],
		["*", "br", brotliDecompressSync],
		["gzip", "gzip", gunzipSync],
		["br;q=0.5, gzip", "gzip", gunzipSync],
		["br; q=0.000, *", "gzip", gunzipSync],
		["br;q=0, gzip;q=0", null, plain],
		["identity;q=1, *;q=0", null, plain],
		["identity, br;q=0.5", null, plain],
		["", null, plain],
	] as const) {
		const headers = { "accept-encoding": accepted };
		const response = get(path, headers);
		const body = Buffer.from(await response.arrayBuffer());
		expect(response.headers.get("content-encoding")).toBe(encoding);
		expect(response.headers.get("vary")).toContain("accept-encoding");
		expect(decode(body).toString()).toBe(script);
		if (encoding) expect(body.length).toBeLessThan(script.length);

		const head = get(path, headers, "HEAD");
		expect(head.status).toBe(200);
		expect(await head.text()).toBe("");
		for (const { headers } of [response, head]) {
			expect(headers.get("content-length")).toBe(String(body.length));
		}
		expect(head.headers.get("content-encoding")).toBe(encoding);
		etags.add(response.headers.get("etag"));
	}

	// Only a weak tag may stand for the same file in several encodings.
	const [etag, ...others] = etags;
	expect(etag).toMatch(/^W\/"[\w-]+"$/);
	expect(others).toEqual([]);
	for (const known of [`${etag}`, `"other", ${etag?.slice(2)}`]) {
		const response = get(path, { "if-none-match": known });
		expect(response.status).toBe(304);
		expect(response.headers.get("etag")).toBe(etag);
		expect(response.headers.get("vary")).toContain("accept-encoding");
	}
	expect(get(path, { "if-none-match": 'W/"other"' }).status).toBe(200);
});

test("the web Function reads a long If-None-Match without extra work", async () => {
	const root = await copyFixture();
	await buildApp(root);
	const get = await loadFrontend(root);
	const etag = get("/").headers.get("etag");
	const known = `"${" ".repeat(100_000)}" , ${etag}`;
	const start = performance.now();
	expect(get("/", { "if-none-match": known }).status).toBe(304);
	expect(performance.now() - start).toBeLessThan(1000);
});

test("without web in neon.ts the build is only static files", async () => {
	const root = await copyFixture();
	await removeWeb(root);
	await buildApp(root);
	expect((await readdir(join(root, "dist"))).sort()).toEqual([
		"assets",
		"index.html",
		"robots.txt",
	]);
});

test.each([
	["server/greeting.ts", 'import { greeting } from "../server/greeting";'],
	["functions/chat.ts", 'import greeting from "../functions/chat";'],
	["shared/api.ts", 'import { api as greeting } from "../shared/api";'],
	["neon.ts", 'import greeting from "../neon";'],
	["web/hook/index.ts", 'import greeting from "./hook/index";'],
])("browser code that imports %s fails the build", async (file, statement) => {
	const root = await copyFixture();
	const source = `${statement}\nconsole.log(greeting);\n`;
	await writeFile(join(root, "web/bad.ts"), source);
	await mkdir(join(root, "web/hook"));
	await writeFile(join(root, "web/hook/index.ts"), "export default 1;\n");
	await editConfig(root, "functions/chat.ts", "web/hook");
	const main = join(root, "web/main.ts");
	await writeFile(main, `import "./bad";\n${await readFile(main, "utf8")}`);
	await expect(buildApp(root)).rejects.toThrow(`web/bad.ts imports ${file}`);
});

test("browser code cannot import a Function outside the project", async () => {
	const parent = await copyFixture();
	const root = join(parent, "app");
	await cp(join(import.meta.dirname, "fixture"), root, { recursive: true });
	await rename(join(root, "functions/chat.ts"), join(parent, "chat.ts"));
	await editConfig(root, "functions/chat.ts", "../chat.ts");
	await cp(join(parent, ".env.local"), join(root, ".env.local"));
	const main = join(root, "web/main.ts");
	const source = await readFile(main, "utf8");
	await writeFile(main, `import "../../chat";\n${source}`);
	await expect(buildApp(root)).rejects.toThrow(
		"web/main.ts imports ../chat.ts",
	);
});

test("a worker can call Functions and cannot import server code", async () => {
	const root = await copyFixture();
	const main = join(root, "web/main.ts");
	const worker = join(root, "web/worker.ts");
	await writeFile(
		main,
		`${await readFile(main, "utf8")}\nnew Worker(new URL("./worker.ts", import.meta.url), { type: "module" });\n`,
	);
	await writeFile(
		worker,
		'import { functionUrl } from "@neon/vite/client";\npostMessage(functionUrl("chat"));\n',
	);
	const { names } = await buildApp(root);
	const name = names.find((file) => file.startsWith("worker")) ?? "";
	const script = await readFile(join(root, "dist/assets", name), "utf8");
	expect(script).toContain(deployed("chat"));

	await writeFile(
		worker,
		'import { greeting } from "../server/greeting";\npostMessage(greeting);\n',
	);
	await expect(buildApp(root)).rejects.toThrow(
		"web/worker.ts imports server/greeting.ts",
	);

	await writeFile(
		main,
		'new Worker(new URL("../functions/chat.ts", import.meta.url), { type: "module" });\n',
	);
	await expect(buildApp(root)).rejects.toThrow(
		"The browser loads functions/chat.ts",
	);
});

test("a definition elsewhere is found through the api option, and a missing one is named by call", async () => {
	const root = await copyFixture();
	await removeWeb(root);
	const definition = await readFile(join(root, "shared/api.ts"), "utf8");
	await mkdir(join(root, "contract"));
	await writeFile(join(root, "contract/http.ts"), definition);
	const plugins = (path: string) => [neon({ api: path })];
	const read = async () => {
		const assets = join(root, "dist/assets");
		const name = (await readdir(assets)).find((file) =>
			file.endsWith(".js"),
		);
		return readFile(join(assets, name ?? ""), "utf8");
	};
	await build(viteConfig(root, { plugins: plugins("contract/http.ts") }));
	expect(await read()).toContain("/api/projects/:id");
	await build(viteConfig(root, { plugins: plugins("contract/missing.ts") }));
	expect(await read()).toContain(
		"there is no API definition at contract/missing.ts",
	);
});
