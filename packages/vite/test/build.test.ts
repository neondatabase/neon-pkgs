import { chmod, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { pathToFileURL } from "node:url";
import { neon } from "@neon/vite";
import { build } from "vite";
import { expect, test, vi } from "vitest";
import { branch, copyFixture, viteConfig } from "./app";

const deployed = (slug: string) =>
	`https://${branch.NEON_BRANCH_ID}-${slug}${branch.NEON_FUNCTION_HOST_SUFFIX}`;

/** Puts a `neon` on the PATH that answers as the CLI does for this branch. */
async function installCli(root: string, isDefault: boolean) {
	const bin = join(root, "bin");
	await mkdir(bin);
	const script = `#!/usr/bin/env node
const expected = "branches get ${branch.NEON_BRANCH_ID} --output json --project-id project-1";
if (process.argv.slice(2).join(" ") !== expected) process.exit(1);
console.log(JSON.stringify({ default: ${isDefault} }));
`;
	await writeFile(join(bin, "neon"), script);
	await chmod(join(bin, "neon"), 0o755);
	vi.stubEnv("PATH", `${bin}${delimiter}${process.env.PATH}`);
}

async function buildApp(root: string, isDefault = false) {
	await installCli(root, isDefault);
	try {
		await build(viteConfig(root));
	} finally {
		vi.unstubAllEnvs();
	}
	const assets = join(root, "dist/assets");
	const names = await readdir(assets);
	const script = names.find((name) => name.endsWith(".js"));
	if (!script) throw new Error("The build wrote no script");
	return { names, script: await readFile(join(assets, script), "utf8") };
}

const removeWeb = async (root: string) => {
	const path = join(root, "neon.ts");
	const source = await readFile(path, "utf8");
	await writeFile(path, source.replace(/^\s*web: .*\n/m, ""));
};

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

test("the default branch uses the custom domain, and other branches do not", async () => {
	const { script } = await buildApp(await copyFixture(), true);
	expect(script).toContain("https://api.example.com");
	expect(script).toContain(deployed("chat"));
	expect(script).not.toContain(deployed("api"));
	const other = await buildApp(await copyFixture(), false);
	expect(other.script).not.toContain("https://api.example.com");
});

test("a custom domain without an answer from the CLI fails the build", async () => {
	const root = await copyFixture();
	vi.stubEnv("PATH", join(root, "nothing-here"));
	await expect(build(viteConfig(root))).rejects.toThrow(
		"Install `neon` and sign in",
	);
	vi.unstubAllEnvs();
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

	expect(await get(path).text()).toBe(script);
	const zipped = get(path, { "accept-encoding": "gzip, br" });
	expect(zipped.headers.get("content-encoding")).toBe("gzip");
	expect(zipped.headers.get("vary")).toContain("accept-encoding");
	const size = Number(zipped.headers.get("content-length"));
	expect(size).toBeLessThan(script.length);
	const stream = zipped.body?.pipeThrough(new DecompressionStream("gzip"));
	expect(await new Response(stream).text()).toBe(script);

	const etag = zipped.headers.get("etag") ?? "";
	expect(get(path, { "if-none-match": `W/${etag}` }).status).toBe(304);
	const head = get(path, {}, "HEAD");
	expect([head.status, head.headers.get("content-length")]).toEqual([
		200,
		String(Buffer.byteLength(script)),
	]);
	expect(await head.text()).toBe("");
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
])("browser code that imports %s fails the build", async (file, statement) => {
	const root = await copyFixture();
	const source = `${statement}\nconsole.log(greeting);\n`;
	await writeFile(join(root, "web/bad.ts"), source);
	const main = join(root, "web/main.ts");
	await writeFile(main, `import "./bad";\n${await readFile(main, "utf8")}`);
	await expect(buildApp(root)).rejects.toThrow(`web/bad.ts imports ${file}`);
});

test("a definition elsewhere is found through the api option, and a missing one is named by call", async () => {
	const root = await copyFixture();
	const definition = await readFile(join(root, "shared/api.ts"), "utf8");
	await mkdir(join(root, "contract"));
	await writeFile(join(root, "contract/http.ts"), definition);
	await removeWeb(root);
	await installCli(root, false);
	const plugins = (path: string) => [neon({ api: path })];
	const read = async () => {
		const assets = join(root, "dist/assets");
		const name = (await readdir(assets)).find((file) =>
			file.endsWith(".js"),
		);
		return readFile(join(assets, name ?? ""), "utf8");
	};
	await build(viteConfig(root, { plugins: plugins("contract/http.ts") }));
	expect(await read()).toContain("/projects/:id");
	await build(viteConfig(root, { plugins: plugins("contract/missing.ts") }));
	expect(await read()).toContain(
		"there is no API definition at contract/missing.ts",
	);
	vi.unstubAllEnvs();
});
