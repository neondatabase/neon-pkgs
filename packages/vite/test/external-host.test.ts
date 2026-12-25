import { once } from "node:events";
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { build } from "vite";
import { expect, onTestFinished, test, vi } from "vitest";
import {
	branch,
	collectLogs,
	copyFixture,
	viteConfig,
	writeDotenv,
} from "./app";

/** What a host has to set. */
const host = {
	NEON_BRANCH_ID: "br-main-1",
	NEON_FUNCTION_HOST_SUFFIX: ".compute.c-3.us-east-1.aws.neon.tech",
};
const onNeon = (
	slug: string,
	{ NEON_BRANCH_ID, NEON_FUNCTION_HOST_SUFFIX } = host,
) => `https://${NEON_BRANCH_ID}-${slug}${NEON_FUNCTION_HOST_SUFFIX}`;

async function edit(root: string, file: string, from: string, to: string) {
	const path = join(root, file);
	const source = await readFile(path, "utf8");
	expect(source).toContain(from);
	await writeFile(path, source.replaceAll(from, to));
}

/** The app as a host checks it out: without `web`, dotenv files and, unless linked, `.neon`. */
async function checkout({ linked = false } = {}) {
	const root = await copyFixture({});
	await rm(join(root, ".env.local"));
	if (!linked) await rm(join(root, ".neon"));
	await edit(
		root,
		"neon.ts",
		'web: { name: "Web", source: "dist/web.mjs" },',
		"",
	);
	await edit(root, "shared/api.ts", '", "/', '", "/api/');
	return root;
}

/** The app as it is built for Neon, with `web`. */
async function hosted(config: string) {
	const root = await copyFixture(branch);
	await edit(root, "neon.ts", "defineConfig({", `defineConfig({\n${config}`);
	return root;
}

async function hostedBy(policy: string) {
	const root = await hosted(`branch: ${policy},`);
	const path = join(root, "neon.ts");
	const source = await readFile(path, "utf8");
	await writeFile(
		path,
		`${source}\nfunction domains(web: string, api: string) {\n	return { functions: { web: { customDomains: [web] }, api: { customDomains: [api] } } };\n}\n`,
	);
	return root;
}

async function addStaticDomains(root: string) {
	for (const [name, domain] of [
		["Web", "example.com"],
		["API", "api.example.com"],
	]) {
		await edit(
			root,
			"neon.ts",
			`name: "${name}",`,
			`name: "${name}", customDomains: ["${domain}"],`,
		);
	}
}

/** Builds, and returns what the page script exports for a page on `origin`. */
async function buildWith(root: string, variables: Record<string, string> = {}) {
	const { lines, logger } = collectLogs();
	// Vite would still look for the font after a build that fails, and warn about it.
	await writeFile(join(root, "web/styles.css"), "");
	for (const [name, value] of Object.entries(variables)) {
		vi.stubEnv(name, value);
	}
	await build(
		viteConfig(root, {
			build: { modulePreload: { polyfill: false } },
			customLogger: logger,
		}),
	).finally(() => vi.unstubAllEnvs());
	const assets = join(root, "dist/assets");
	const names = (await readdir(assets)).filter((name) =>
		name.endsWith(".js"),
	);
	const scripts = await Promise.all(
		names.map((name) => readFile(join(assets, name), "utf8")),
	);
	const on = (origin: string) => run(scripts.join("\n"), origin);
	return { on, log: lines.join("\n") };
}

/** The built page script puts its exports on the global object. */
function run(script: string, origin: string) {
	const page: Record<string, unknown> = { location: new URL(origin) };
	const body = script.replace(/export\s*\{[^}]*\};?/g, "");
	const assign = Object.assign;
	new Function("globalThis", "location", "Object", body)(
		Object.assign(page, { fetch }),
		page.location,
		Object.create(Object, { assign: { value: assign } }),
	);
	const { asUser, call, functionUrl } = page;
	if (
		typeof functionUrl !== "function" ||
		typeof call !== "function" ||
		typeof asUser !== "function"
	) {
		throw new Error("Nothing exported");
	}
	return { asUser, call, functionUrl };
}

const app = "https://app.example.com";

test("on another host, api is on the page's origin and every other Function on its branch", async () => {
	const root = await checkout();
	// Neither matters there, so the build needs no name, sign-in or API key.
	await edit(
		root,
		"neon.ts",
		'name: "API",',
		'name: "API", customDomains: ["api.example.com"],',
	);
	await edit(
		root,
		"neon.ts",
		"defineConfig({",
		`defineConfig({
	branch: ({ name, isDefault, parentId }) => {
		if (!name) throw new Error("no name");
		return { functions: { api: { customDomains: [isDefault || parentId ? "a.example.com" : "b.example.com"] } } };
	},`,
	);
	const { on, log } = await buildWith(root, host);
	expect(log).toContain("the Functions of branch br-main-1.");
	for (const origin of [app, "https://preview-1.example.app"]) {
		const { functionUrl } = on(origin);
		expect(functionUrl("api")).toBe(origin);
		expect(functionUrl("chat")).toBe(onNeon("chat"));
		expect(() => functionUrl("web")).toThrow('no Function "web"');
	}
});

test("a build without a branch says what to set and what to run", async () => {
	await expect(buildWith(await checkout())).rejects.toThrow(
		/NEON_BRANCH_ID and NEON_FUNCTION_HOST_SUFFIX are not set.*`neon env pull`.*On another host, set/,
	);
	const { NEON_BRANCH_ID } = host;
	await expect(
		buildWith(await checkout({ linked: true }), { NEON_BRANCH_ID }),
	).rejects.toThrow("because NEON_FUNCTION_HOST_SUFFIX is not set");
	// The host forwards to `api`, so an app without another Function calls no Neon URL.
	const root = await checkout();
	await edit(
		root,
		"neon.ts",
		'chat: { name: "Chat", source: "functions/chat.ts" },',
		"",
	);
	const { on } = await buildWith(root);
	expect(on(app).functionUrl("api")).toBe(app);
});

test("the environment wins over a .neon file that was uploaded, and not over a dotenv file", async () => {
	const { on } = await buildWith(await checkout({ linked: true }), host);
	expect(on(app).functionUrl("chat")).toBe(onNeon("chat"));
	await expect(buildWith(await copyFixture(), host)).rejects.toThrow(
		"Your environment overrides NEON_BRANCH_ID",
	);
});

test("an endpoint that the host would not forward fails the build", async () => {
	const root = await checkout();
	await edit(root, "shared/api.ts", '"/api/projects/watch/all"', '"/watch"');
	await expect(buildWith(root, host)).rejects.toThrow(
		"The endpoint projects.watch in shared/api.ts is on /watch.",
	);
});

test("a host that answers with its page instead of forwarding is one clear error", async () => {
	const { on } = await buildWith(await checkout(), host);
	const server = createServer((_, response) => {
		response.setHeader("content-type", "text/html; charset=utf-8");
		response.end("<!doctype html>");
	});
	onTestFinished(() => void server.close());
	await once(server.listen(0, "127.0.0.1"), "listening");
	const address = server.address();
	if (typeof address !== "object" || !address) throw new Error("No port");
	const origin = `http://127.0.0.1:${address.port}`;
	const { asUser, call } = on(origin);
	const problem = `answered with a page (status 200). ${origin} has to forward /api/*`;
	await expect(call("whoami")).rejects.toThrow(
		`${origin}/api/whoami ${problem}`,
	);
	const ana = asUser("ana", { onSessionEnd() {} });
	await expect(ana.token()).rejects.toThrow(
		`${origin}/api/auth/token ${problem}`,
	);
	// The token is for the other Functions, and never for what is on the page's origin.
	await expect(ana.fetch(`${origin}/api/whoami`)).rejects.toThrow(
		'is not on a Function other than "api"',
	);
});

test.each<[kind: string, policy: string, others?: Record<string, string>]>([
	["static domains", 'domains("example.com", "api.example.com")'],
	[
		"a policy by facts of which the build covers every value",
		'({ isDefault, isProtected }) => !isDefault && isProtected ? domains("example.com", "api.example.com") : domains("dev.example.org", "api.example.org")',
		{ "https://dev.example.org": "https://api.example.org" },
	],
	[
		"a policy by name that refuses some branches",
		'({ name, isDefault, isProtected }) => { if (isDefault && !isProtected) throw new Error("no"); return domains(name === "dev" ? "example.com" : "wrong.example.com", "api.example.com"); }',
	],
])("next to web, api is on the custom domain only for a page on one: %s", async (kind, policy, others = {}) => {
	const isStatic = kind === "static domains";
	const root = await (isStatic ? hosted("") : hostedBy(policy));
	if (isStatic) await addStaticDomains(root);
	const { on } = await buildWith(root);
	const apiOf = (origin: string) => on(origin).functionUrl("api");
	expect(apiOf("https://example.com")).toBe("https://api.example.com");
	for (const [page, api] of Object.entries(others)) {
		expect(apiOf(page)).toBe(api);
	}
	expect(on("https://example.com").functionUrl("chat")).toBe(
		onNeon("chat", branch),
	);
	// A page of this branch anywhere else must not reach the API of another branch.
	for (const origin of [
		onNeon("web", branch),
		app,
		"http://localhost:4173",
	]) {
		expect(apiOf(origin)).toBe(onNeon("api", branch));
	}
});

test("a policy that does not settle where api is for a page stops the build", async () => {
	for (const api of [
		'isDefault ? "api.example.com" : "api-" + name + ".example.com"',
		// Otherwise a page of another branch could call the API of the default one.
		'...(isDefault ? ["api.example.com"] : [])',
	]) {
		const root = await hosted(
			`branch: ({ name, isDefault }) => ({ functions: { web: { customDomains: [\`\${name}.example.com\`] }, api: { customDomains: [${api}] } } }),`,
		);
		await expect(buildWith(root)).rejects.toThrow(
			/"web" the domain dev\.example\.com .* Choose both domains by the same condition/,
		);
	}
});

test.each([
	[
		"parentId",
		'({ parentId }) => domains("example.com", parentId === "br-main-1" ? "api-preview.example.com" : "api.example.com")',
	],
	[
		"expiresAt",
		'(branch) => domains("example.com", branch.expiresAt === "2027-01-31T00:00:00Z" ? "api-preview.example.com" : "api.example.com")',
	],
	[
		"parentId",
		'({ parentId }) => parentId ? domains("example.com", "api.example.com") : {}',
	],
	[
		"parentId",
		'(branch) => domains("example.com", "parentId" in branch ? "api-preview.example.com" : "api.example.com")',
	],
	[
		"expiresAt",
		'(branch) => domains("example.com", Object.hasOwn(branch, "expiresAt") ? "api-preview.example.com" : "api.example.com")',
	],
	// Only the default branch gets domains without a read, and the build can't tell which one it is.
	[
		"parentId",
		'(branch) => branch.isDefault ? domains(branch.name + ".example.com", "api.example.com") : branch.parentId === "br-main-1" ? domains(branch.name + ".example.com", "api-preview.example.com") : {}',
	],
])("a build does not guess %s when domains can depend on it: %s", async (fact, policy) => {
	const root = await hostedBy(policy);
	await expect(buildWith(root)).rejects.toThrow(
		`The build does not know \`${fact}\`, and the custom domains`,
	);
});

test("a policy can read any fact for something other than domains", async () => {
	const compute =
		'({ postgres: { computeSettings: { autoscalingLimitMaxCu: branch.parentId === "br-main-1" || branch.expiresAt ? 1 : 2 } } })';
	const withStaticDomains = await hostedBy(`(branch) => ${compute}`);
	await addStaticDomains(withStaticDomains);
	const withDomainsByName = await hostedBy(
		`(branch) => branch.name === "dev" ? domains("example.com", "api.example.com") : ${compute}`,
	);
	for (const root of [withStaticDomains, withDomainsByName]) {
		const { on } = await buildWith(root);
		expect(on("https://example.com").functionUrl("api")).toBe(
			"https://api.example.com",
		);
	}
});

test("a variable of the development server does not reach a build", async () => {
	const { on } = await buildWith(await checkout(), {
		...host,
		NEON_DEV_FUNCTION_PORTS: '{"chat":8788}',
	});
	expect(on(app).functionUrl("chat")).toBe(onNeon("chat"));
	// A page that the Function itself serves is no place for the token.
	const ana = on(onNeon("chat")).asUser("ana", { onSessionEnd() {} });
	await expect(ana.fetch(`${onNeon("chat")}/x`)).rejects.toThrow("the token");
});

test("a dotenv file with the two variables is enough", async () => {
	const root = await checkout();
	await writeDotenv(root, host);
	const { on } = await buildWith(root);
	expect(on(app).functionUrl("chat")).toBe(onNeon("chat"));
});

test("next to web, a policy needs the name of the branch", async () => {
	const root = await hosted("branch: () => ({}),");
	await rm(join(root, ".env.local"));
	await expect(buildWith(root, host)).rejects.toThrow("Set NEON_BRANCH");
});
