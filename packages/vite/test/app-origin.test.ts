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

const main = {
	id: "br-main-1",
	name: "main",
	isDefault: true,
	isProtected: false,
};
const preview = {
	id: "br-preview-1",
	name: "preview",
	isDefault: false,
	isProtected: false,
};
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
			`"web" is on ${web} and "api" is on ${api}, which are different sites`,
		);
	}
});

test("a custom domain on web alone stops the deploy", () => {
	const check = (domains: { web?: string; api?: string }) =>
		resolveAppOrigin(app(domains), { branch: main });
	expect(() => check({ web: "example.com" })).toThrow(
		'"web" has a custom domain and "api" has none',
	);
	// The page on the URL of `web` calls the URL of `api`.
	expect(check({ api: "api.example.com" })).toBe(webUrl);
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
	expect(
		resolveAppOrigin(config("api-preview.example.com"), {
			branch: preview,
		}),
	).toBe("https://preview.example.com");
	expect(() =>
		resolveAppOrigin(config("example.org"), { branch: preview }),
	).toThrow("different sites");
});

test("a fact that was not passed stops the deploy when domains can depend on it", () => {
	const byParent: Config = {
		...app({}),
		branch: (branch) => {
			const site = "parentId" in branch ? "example.com" : "example.org";
			return {
				functions: {
					web: { customDomains: [site] },
					api: { customDomains: [`api.${site}`] },
				},
			};
		},
	};
	const check = (facts: { parentId?: string }) =>
		resolveAppOrigin(byParent, { branch: { ...preview, ...facts } });
	expect(() => check({})).toThrow(
		"`resolveAppOrigin` does not know `parentId`, and the custom domains",
	);
	expect(check({ parentId: "br-main-1" })).toBe("https://example.com");
	// It has no parent, and `neon deploy` leaves the key out then.
	expect(check({ parentId: undefined })).toBe("https://example.org");

	const byExpiration: Config = {
		...byParent,
		branch: ({ expiresAt }) => ({
			functions: {
				web: {
					customDomains:
						expiresAt === "2027-01-31T00:00:00Z"
							? ["preview.example.com"]
							: ["example.com"],
				},
			},
		}),
	};
	expect(() => resolveAppOrigin(byExpiration, { branch: preview })).toThrow(
		"`expiresAt`",
	);
});

test("a fact that is known to be missing does not hide one that was not passed", () => {
	const config: Config = {
		...app({}),
		branch: (branch) => {
			if ("parentId" in branch) return {};
			const site = branch.expiresAt ? "example.com" : "example.org";
			return { functions: { web: { customDomains: [site] } } };
		},
	};
	const root = { ...main, parentId: undefined };
	expect(() => resolveAppOrigin(config, { branch: root })).toThrow(
		"does not know `expiresAt`, and",
	);
});

test("a fact that domains can't depend on need not be passed", () => {
	const config: Config = {
		...app({}),
		branch: ({ parentId }) => ({
			postgres: {
				computeSettings: { autoscalingLimitMaxCu: parentId ? 1 : 2 },
			},
		}),
	};
	expect(resolveAppOrigin(config, { branch: main })).toBe(webUrl);
	const elsewhere: Config = {
		...app({}, false),
		branch: ({ parentId }) => ({
			functions: {
				api: { customDomains: parentId ? ["api.example.com"] : [] },
			},
		}),
	};
	const origin = "https://example.com";
	expect(resolveAppOrigin(elsewhere, { branch: main, origin })).toBe(origin);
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
	expect(check).toThrow('"api" has none');
	expect(() =>
		resolveAppOrigin(app({}), {
			branch: main,
			origin: "https://example.com/app",
		}),
	).toThrow("without a path");
});

test("a frontend on another host needs APP_ORIGIN, and no custom domain", () => {
	const config = app({}, false);
	expect(() => resolveAppOrigin(config, { branch: main })).toThrow(
		"(APP_ORIGIN) is missing",
	);
	const origin = "https://example.com";
	vi.stubEnv("NEON_FUNCTION_HOST_SUFFIX", undefined);
	expect(resolveAppOrigin(config, { branch: main, origin })).toBe(origin);
});
