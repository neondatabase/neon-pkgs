import { type Config, defineConfig } from "@neon/config/v1";
import { resolveAppOrigin } from "@neon/vite/deploy";
import { beforeEach, expect, test, vi } from "vitest";
import { branch as variables } from "./app";

beforeEach(() => {
	vi.stubEnv(
		"NEON_FUNCTION_HOST_SUFFIX",
		variables.NEON_FUNCTION_HOST_SUFFIX,
	);
	return () => vi.unstubAllEnvs();
});

const main = { id: "br-main-1", name: "main", isDefault: true };
const preview = { id: "br-preview-1", name: "preview", isDefault: false };
const webUrl = `https://${main.id}-web${variables.NEON_FUNCTION_HOST_SUFFIX}`;

const app = (domains: { web?: string; api?: string }, hasWeb = true): Config =>
	defineConfig({
		functions: {
			...(hasWeb && {
				web: {
					name: "Web",
					source: "web.mjs",
					...(domains.web && { customDomains: [domains.web] }),
				},
			}),
			api: {
				name: "API",
				source: "api.ts",
				...(domains.api && { customDomains: [domains.api] }),
			},
		},
	});

test("the origin is the URL of web, or its custom domain", () => {
	expect(resolveAppOrigin(app({}), { branch: main })).toBe(webUrl);
	const domains = { web: "example.com", api: "api.example.com" };
	const origin = "https://example.com";
	expect(resolveAppOrigin(app(domains), { branch: main })).toBe(origin);
	expect(resolveAppOrigin(app(domains), { branch: main, origin })).toBe(
		origin,
	);
	// A preview on another host does not need the URL of web.
	vi.stubEnv("NEON_FUNCTION_HOST_SUFFIX", undefined);
	expect(resolveAppOrigin(app({}), { branch: preview, origin })).toBe(origin);
	vi.stubEnv(
		"NEON_FUNCTION_HOST_SUFFIX",
		variables.NEON_FUNCTION_HOST_SUFFIX,
	);
	// The domains belong to the default branch.
	expect(resolveAppOrigin(app(domains), { branch: preview })).toBe(
		webUrl.replace(main.id, preview.id),
	);
});

test.each([
	["one site", "shop.example.co.uk", "api.example.co.uk", true],
	["one site in upper case", "Example.com", "api.example.com", true],
	["a public suffix in common", "one.co.uk", "two.co.uk", false],
	["a host for many apps", "one.vercel.app", "two.vercel.app", false],
	["two registered domains", "example.com", "example-api.com", false],
])("two custom domains with %s", (_case, web, api, isAllowed) => {
	const check = () => resolveAppOrigin(app({ web, api }), { branch: main });
	if (isAllowed) expect(check()).toBe(`https://${web.toLowerCase()}`);
	else {
		expect(check).toThrow(
			`"web" is on https://${web} and "api" is on https://${api}, which are different sites`,
		);
	}
});

test("a custom domain on only one of them stops the deploy", () => {
	const check = (domains: { web?: string; api?: string }) => () =>
		resolveAppOrigin(app(domains), { branch: main });
	const apiUrl = webUrl.replace("-web.", "-api.");
	expect(check({ web: "example.com" })).toThrow(
		`"web" is on https://example.com and "api" is on ${apiUrl}, which are different sites`,
	);
	expect(check({ api: "api.example.com" })).toThrow(
		`"web" is on ${webUrl} and "api" is on https://api.example.com`,
	);
});

test("the domains that neon.ts gives a branch are checked on every branch", () => {
	const config = (api: string): Config => ({
		...app({}),
		branch: ({ name, isProtected }) => ({
			functions: {
				web: { customDomains: [`${name}.example.com`] },
				api: { customDomains: isProtected ? [] : [api] },
			},
		}),
	});
	const branch = { ...preview, isProtected: false };
	expect(
		resolveAppOrigin(config("api-preview.example.com"), { branch }),
	).toBe("https://preview.example.com");
	expect(() => resolveAppOrigin(config("example.org"), { branch })).toThrow(
		"different sites",
	);
	for (const unknown of [preview, { ...preview, isProtected: undefined }]) {
		expect(() =>
			resolveAppOrigin(config("example.org"), { branch: unknown }),
		).toThrow("branch.isProtected, which is not known");
	}
});

test("a branch without a parent looks to neon.ts as it does in a deploy", () => {
	const config: Config = {
		...app({}),
		branch: (branch) =>
			Object.hasOwn(branch, "parentId")
				? {}
				: {
						functions: {
							web: { customDomains: ["example.com"] },
							api: { customDomains: ["api.example.com"] },
						},
					},
	};
	const branch = { ...main, isProtected: false, expiresAt: undefined };
	expect(
		resolveAppOrigin(config, {
			branch: { ...branch, parentId: undefined },
		}),
	).toBe("https://example.com");
	expect(() => resolveAppOrigin(config, { branch })).toThrow(
		"branch.parentId, which is not known",
	);
});

test("web can be on any of its domains", () => {
	const domains = ["example.com", "www.example.com"];
	const config = defineConfig({
		functions: {
			web: { name: "Web", source: "web.mjs", customDomains: domains },
			api: {
				name: "API",
				source: "api.ts",
				customDomains: ["api.example.com"],
			},
		},
	});
	const origin = "https://www.example.com";
	expect(resolveAppOrigin(config, { branch: main, origin })).toBe(origin);
});

test("an APP_ORIGIN that web is not on stops the deploy, with every other problem", () => {
	const check = () =>
		resolveAppOrigin(app({ web: "example.com" }), {
			branch: main,
			origin: "https://old.example.com",
		});
	expect(check).toThrow('but "web" is on https://example.com');
	expect(check).toThrow("which are different sites");
	expect(() =>
		resolveAppOrigin(app({}), {
			branch: main,
			origin: "https://example.com/app",
		}),
	).toThrow("without a path");
});

test("a frontend on another host needs APP_ORIGIN, and a warning when the cookie cannot reach the API", () => {
	const warn = vi.fn();
	const check = (api: string | undefined, origin?: string, branch = main) =>
		resolveAppOrigin(app({ api }, false), { branch, origin, warn });
	expect(() => check(undefined)).toThrow("(APP_ORIGIN) is missing");

	const origin = "https://example.com";
	expect(check("api.example.com", origin)).toBe(origin);
	expect(check(undefined, origin, preview)).toBe(origin);
	expect(warn).not.toHaveBeenCalled();

	expect(check(undefined, origin)).toBe(origin);
	expect(check("api.example.org", origin)).toBe(origin);
	expect(check("api.example.com", "http://example.com")).toBeTruthy();
	expect(warn).toHaveBeenCalledTimes(3);
	expect(warn.mock.calls[0]?.[0]).toContain(
		'"api" has no custom domain on the site of https://example.com',
	);
});
