import {
	chmod,
	mkdir,
	readdir,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { delimiter, join } from "node:path";
import { type NeonOptions, neon } from "@neon/vite";
import { build } from "vite";
import { expect, test, vi } from "vitest";
import { branch, collectLogs, copyFixture, viteConfig } from "./app";

/** What a host has to set. */
const host = {
	NEON_BRANCH_ID: "br-main-1",
	NEON_FUNCTION_HOST_SUFFIX: ".compute.c-3.us-east-1.aws.neon.tech",
};
const onNeon = (
	slug: string,
	{ NEON_BRANCH_ID, NEON_FUNCTION_HOST_SUFFIX } = host,
) => `https://${NEON_BRANCH_ID}-${slug}${NEON_FUNCTION_HOST_SUFFIX}`;

/** The app as a host checks it out: without dotenv files, and without `.neon` unless linked. */
async function checkout({ linked = false } = {}) {
	const root = await copyFixture({});
	await rm(join(root, ".env.local"));
	if (!linked) await rm(join(root, ".neon"));
	return root;
}

async function edit(root: string, from: string, to: string) {
	const path = join(root, "neon.ts");
	const source = await readFile(path, "utf8");
	expect(source).toContain(from);
	await writeFile(path, source.replace(from, to));
}
const addDomain = (root: string) =>
	edit(
		root,
		'name: "API",',
		'name: "API", customDomains: ["api.example.com"],',
	);
const chooseByName = (root: string) =>
	edit(
		root,
		"export default defineConfig({",
		`export default defineConfig({
	branch: ({ name }) => ({
		functions: {
			api: {
				customDomains:
					name === "main" ? ["api.example.com"] : name.startsWith("pr-") ? [\`api-\${name}.example.com\`] : [],
			},
		},
	}),`,
	);

/** Builds, runs the page script on `origin`, and returns its `functionUrl`. */
async function buildWith(
	root: string,
	variables: Record<string, string>,
	options: NeonOptions = {},
	origin = "https://app.example.com/board",
) {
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
			plugins: [neon(options)],
		}),
	).finally(() => vi.unstubAllEnvs());
	const assets = join(root, "dist/assets");
	const names = (await readdir(assets)).filter((name) =>
		name.endsWith(".js"),
	);
	const scripts = await Promise.all(
		names.map((name) => readFile(join(assets, name), "utf8")),
	);
	const functionUrl = run(scripts.join("\n"), origin);
	return { functionUrl, log: lines.join("\n") };
}

/** The built page script puts its exports on the global object. */
function run(script: string, origin: string) {
	const page: Record<string, unknown> = { location: new URL(origin) };
	const body = script.replace(/export\s*\{[^}]*\};?/g, "");
	const assign = Object.assign;
	new Function("globalThis", "location", "Object", body)(
		page,
		page.location,
		Object.create(Object, { assign: { value: assign } }),
	);
	const { functionUrl } = page;
	if (typeof functionUrl !== "function") throw new Error("Nothing exported");
	return (slug: string): unknown => functionUrl(slug);
}

/** Puts a `neon` on the PATH that knows one branch of project-2. */
async function installCli(root: string, answer: object) {
	const bin = join(root, "bin");
	await mkdir(bin);
	const script = `#!/usr/bin/env node
const expected = "branches get ${host.NEON_BRANCH_ID} --output json --project-id project-2";
if (process.argv.slice(2).join(" ") !== expected) process.exit(1);
console.log(${JSON.stringify(JSON.stringify(answer))});
`;
	await writeFile(join(bin, "neon"), script);
	await chmod(join(bin, "neon"), 0o755);
	return {
		NEON_PROJECT_ID: "project-2",
		PATH: `${bin}${delimiter}${process.env.PATH}`,
	};
}

test("two variables of the branch are enough for the URL of every Function", async () => {
	const { functionUrl, log } = await buildWith(await checkout(), host);
	expect(functionUrl("api")).toBe(onNeon("api"));
	expect(functionUrl("chat")).toBe(onNeon("chat"));
	expect(log).toContain("the Functions of branch br-main-1.");
	// The page is what `web` serves.
	expect(() => functionUrl("web")).toThrow(
		'no Function "web" that a page calls',
	);
});

test("a build without a branch says what to set and what to run", async () => {
	await expect(buildWith(await checkout(), {})).rejects.toThrow(
		/NEON_BRANCH_ID and NEON_FUNCTION_HOST_SUFFIX are not set.*`neon link`.*On another host, set/,
	);
	const { NEON_BRANCH_ID } = host;
	await expect(
		buildWith(await checkout({ linked: true }), { NEON_BRANCH_ID }),
	).rejects.toThrow(
		/because NEON_FUNCTION_HOST_SUFFIX is not set.*`neon env pull`/,
	);
});

test("the environment wins over a .neon file that was uploaded", async () => {
	const root = await checkout({ linked: true });
	const { functionUrl, log } = await buildWith(root, {
		...host,
		NEON_BRANCH: "main",
	});
	expect(functionUrl("api")).toBe(onNeon("api"));
	expect(log).toContain("names branch main, and .neon links dev");
});

test("an environment of another branch than the dotenv files stops the build", async () => {
	await expect(buildWith(await copyFixture(), host)).rejects.toThrow(
		"Your environment overrides NEON_BRANCH_ID",
	);
	// The same values are not a conflict, as when a script loads the files first.
	const { functionUrl } = await buildWith(await copyFixture(), branch);
	expect(functionUrl("api")).toBe(onNeon("api", branch));
});

test.each([
	["main", "https://api.example.com"],
	["pr-7", "https://api-pr-7.example.com"],
	["dev", onNeon("api")],
])("neon.ts chooses the domain of branch %s by its name", async (name, url) => {
	const root = await checkout();
	await chooseByName(root);
	const { functionUrl } = await buildWith(root, {
		...host,
		NEON_BRANCH: name,
	});
	expect(functionUrl("api")).toBe(url);
	expect(functionUrl("chat")).toBe(onNeon("chat"));
});

test("a build that can't know the domain stops, and says how it could", async () => {
	const named = await checkout();
	await chooseByName(named);
	const offline = { ...host, PATH: join(named, "nothing-here") };
	await expect(buildWith(named, offline)).rejects.toThrow(
		/depends on branch\.name in neon\.ts[\s\S]*set NEON_BRANCH/,
	);
	const root = await checkout();
	await addDomain(root);
	await expect(
		buildWith(root, { ...offline, NEON_BRANCH: "main" }),
	).rejects.toThrow(
		/depends on branch\.isDefault[\s\S]*choose the domains by name[\s\S]*NEON_API_KEY and NEON_PROJECT_ID.*\nAsking failed: spawn neon ENOENT/,
	);
});

test("the CLI answers for the project of the environment, about the branch that was asked for", async () => {
	const root = await checkout({ linked: true });
	await addDomain(root);
	const answer = { id: host.NEON_BRANCH_ID, name: "main", protected: false };
	const cli = await installCli(root, { ...answer, default: true });
	const { functionUrl } = await buildWith(root, { ...host, ...cli });
	expect(functionUrl("api")).toBe("https://api.example.com");

	const other = await checkout();
	await addDomain(other);
	const wrong = await installCli(other, {
		...answer,
		id: "br-2",
		default: true,
	});
	await expect(buildWith(other, { ...host, ...wrong })).rejects.toThrow(
		/did not describe branch br-main-1/,
	);
});

test("a Function that the host forwards to is on the origin of the page", async () => {
	const options = { sameOrigin: ["api"] };
	const root = await checkout();
	// Only the domain of `api` depends on the default branch, and nobody needs it.
	await addDomain(root);
	const { functionUrl } = await buildWith(root, host, options);
	expect(functionUrl("api")).toBe("https://app.example.com");
	expect(functionUrl("chat")).toBe(onNeon("chat"));

	// Without another Function, the build needs no branch.
	const only = await checkout();
	await edit(
		only,
		'chat: { name: "Chat", source: "functions/chat.ts" },',
		"",
	);
	const alone = await buildWith(only, {}, options);
	expect(alone.functionUrl("api")).toBe("https://app.example.com");
	await expect(
		buildWith(only, {}, { sameOrigin: ["api", "web"] }),
	).rejects.toThrow(
		'names "web", which is not a Function in neon.ts that a page calls',
	);
});
