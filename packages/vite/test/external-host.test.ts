import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { build } from "vite";
import { expect, test, vi } from "vitest";
import { branch, collectLogs, copyFixture, viteConfig } from "./app";

/** A checkout on a host that knows nothing of the Neon branch, or only what `.neon` says. */
async function checkout(
	variables: Record<string, string>,
	{ linked = false } = {},
) {
	const root = await copyFixture({});
	if (!linked) await rm(join(root, ".neon"));
	await rm(join(root, ".env.local"));
	return buildWith(root, variables);
}

async function buildWith(root: string, variables: Record<string, string>) {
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
	const scripts = (await readdir(assets)).filter((name) =>
		name.endsWith(".js"),
	);
	const script = await Promise.all(
		scripts.map((name) => readFile(join(assets, name), "utf8")),
	);
	return { script: script.join("\n"), warnings: lines.join("\n") };
}

/** Runs the built page script, which puts its exports on the global object. */
async function run(script: string, origin: string) {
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

test("a build without a linked branch takes the URLs from its variables", async () => {
	const { script, warnings } = await checkout({
		NEON_FUNCTION_API_URL: "/",
		NEON_FUNCTION_CHAT_URL: "https://chat.example.com/",
	});
	expect(warnings).not.toContain("[neon]");
	const functionUrl = await run(script, "https://app.example.com/board");
	expect(functionUrl("api")).toBe("https://app.example.com");
	expect(functionUrl("chat")).toBe("https://chat.example.com");
});

test("a build without a branch or variables names every one it needs", async () => {
	await expect(checkout({})).rejects.toThrow(
		/Run `neon link`, or .*: NEON_FUNCTION_API_URL, NEON_FUNCTION_CHAT_URL\./,
	);
	await expect(
		checkout({ NEON_FUNCTION_CHAT_URL: "https://chat.example.com" }),
	).rejects.toThrow(/: NEON_FUNCTION_API_URL\./);
});

test("a .neon file without the variables of its branch does not stop a build that has URLs", async () => {
	const { script, warnings } = await checkout(
		{ NEON_FUNCTION_API_URL: "https://api.example.com" },
		{ linked: true },
	);
	expect(warnings).toContain("The build has no URL for chat.");
	const functionUrl = await run(script, "https://app.example.com");
	expect(functionUrl("api")).toBe("https://api.example.com");
	await expect(
		checkout(
			{ NEON_FUNCTION_CHAT_URL: "https://chat.example.com" },
			{ linked: true },
		),
	).rejects.toThrow(
		/branch dev are not set in .* Run `neon env pull`, or .*: NEON_FUNCTION_API_URL\./,
	);
	// Nor does a host that sets only some of them.
	await checkout(
		{ NEON_FUNCTION_API_URL: "/", NEON_BRANCH: "dev" },
		{ linked: true },
	);
	await expect(checkout({}, { linked: true })).rejects.toThrow(
		/Run `neon env pull`, or .*: NEON_FUNCTION_API_URL, NEON_FUNCTION_CHAT_URL\./,
	);
});

test("a Function that the browser may not call is a warning, and an error when it is called", async () => {
	const { script, warnings } = await checkout({
		NEON_FUNCTION_API_URL: "https://api.example.com",
	});
	expect(warnings).toContain(
		"The build has no URL for chat. If the browser calls it, add NEON_FUNCTION_CHAT_URL.",
	);
	const functionUrl = await run(script, "https://app.example.com");
	expect(() => functionUrl("chat")).toThrow("NEON_FUNCTION_CHAT_URL");
});

test("a variable wins over the linked branch", async () => {
	const { script } = await buildWith(await copyFixture(), {
		NEON_FUNCTION_API_URL: "https://api.example.com",
	});
	const functionUrl = await run(script, "https://app.example.com");
	expect(functionUrl("api")).toBe("https://api.example.com");
	for (const slug of ["chat", "web"]) {
		expect(functionUrl(slug)).toBe(
			`https://${branch.NEON_BRANCH_ID}-${slug}${branch.NEON_FUNCTION_HOST_SUFFIX}`,
		);
	}
});

test.each([
	"api.example.com",
	"/api",
	"ftp://api.example.com",
	"https://api.example.com/?a=1",
])("%s is not the URL of a Function", async (value) => {
	await expect(checkout({ NEON_FUNCTION_API_URL: value })).rejects.toThrow(
		`NEON_FUNCTION_API_URL is ${JSON.stringify(value)}`,
	);
});
