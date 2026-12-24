import { type Config, defineConfig } from "@neon/config/v1";
import {
	type FunctionUrlsOptions,
	functionUrls,
	UnknownBranchFactsError,
} from "@neon-internals/env-core/function-urls";
import { expect, test } from "vitest";

const hostSuffix = ".compute.c-2.us-east-2.aws.neon.tech";
const neonUrl = (slug: string) => `https://br-one-${slug}${hostSuffix}`;
const FACTS = ["isDefault", "isProtected", "parentId", "expiresAt"] as const;

const app = (branch?: Config["branch"], domains?: string[]) =>
	defineConfig({
		functions: {
			api: {
				name: "API",
				source: "api.ts",
				...(domains && { customDomains: domains }),
			},
			chat: { name: "Chat", source: "chat.ts" },
		},
		branch,
	});

const resolve = (config: Config, options: Partial<FunctionUrlsOptions> = {}) =>
	functionUrls(config, {
		branch: { id: "br-one", name: "main" },
		hostSuffix,
		unknown: FACTS,
		...options,
	});

/** The facts that the URLs depend on. */
function missing(config: Config, options?: Partial<FunctionUrlsOptions>) {
	try {
		resolve(config, options);
	} catch (error) {
		if (error instanceof UnknownBranchFactsError) return error.facts;
		throw error;
	}
	return [];
}

const apiOn = (domain: string) => ({
	functions: { api: { customDomains: [domain] } },
});

test("without custom domains, nothing but the ID and the suffix matters", () => {
	expect(resolve(app())).toEqual({
		api: [neonUrl("api")],
		chat: [neonUrl("chat")],
	});
	// A policy that reads facts for something else.
	const policy: Config["branch"] = (branch) => ({
		protected: branch.isDefault,
		ttl: branch.isProtected ? undefined : "7d",
	});
	expect(resolve(app(policy)).api).toEqual([neonUrl("api")]);
	expect(() => resolve(app(), { hostSuffix: undefined })).toThrow(
		"NEON_FUNCTION_HOST_SUFFIX is not set",
	);
});

test("static custom domains belong to the default branch", () => {
	const config = app(undefined, ["API.example.com", "api.example.org"]);
	const on = (isDefault: boolean) =>
		resolve(config, {
			branch: { id: "br-one", name: "main", isDefault },
			unknown: [],
		}).api;
	expect(on(true)).toEqual([
		"https://api.example.com",
		"https://api.example.org",
	]);
	expect(on(false)).toEqual([neonUrl("api")]);
	expect(missing(config)).toEqual(["isDefault"]);
	// The one that is asked for has no custom domain.
	expect(resolve(config, { slugs: ["chat"] })).toEqual({
		chat: [neonUrl("chat")],
	});
});

test("a policy can choose the domains by name, and then the default does not matter", () => {
	const config = app(({ name }) =>
		name === "main"
			? apiOn("api.example.com")
			: name.startsWith("pr-")
				? apiOn(`api-${name}.example.com`)
				: {},
	);
	const on = (name: string) =>
		resolve(config, { branch: { id: "br-one", name } }).api?.[0];
	expect(on("main")).toBe("https://api.example.com");
	expect(on("pr-7")).toBe("https://api-pr-7.example.com");
	expect(on("dev")).toBe(neonUrl("api"));
});

test("a fact that the domains depend on is named when it is unknown", () => {
	const nameless = {
		branch: { id: "br-one", name: "" },
		unknown: ["name", ...FACTS],
	} as const;
	// The empty placeholder would make this one throw.
	const strict = app(({ name }) => {
		if (!name) throw new Error("no name");
		return {};
	});
	expect(missing(strict, nameless)).toEqual(["name"]);
	const both = app(({ isDefault, isProtected }) =>
		isDefault && isProtected ? apiOn("api.example.com") : {},
	);
	expect(missing(both)).toEqual(["isDefault", "isProtected"]);
	const root = app((branch) =>
		"parentId" in branch ? {} : apiOn("api.example.com"),
	);
	expect(missing(root)).toEqual(["parentId"]);
	expect(resolve(root, { unknown: [] }).api).toEqual([
		"https://api.example.com",
	]);
});

test.each<[string, Config["branch"]]>([
	[
		"a copy",
		(branch) => ({ ...branch }).parentId ? {} : apiOn("a.example.com"),
	],
	[
		"the rest",
		({ name: _, ...rest }) => (rest.parentId ? {} : apiOn("a.example.com")),
	],
	[
		"hasOwn",
		(branch) =>
			Object.hasOwn(branch, "parentId") ? {} : apiOn("a.example.com"),
	],
])("a policy that looks at %s of the branch needs every fact", (_, policy) => {
	expect(missing(app(policy))).toContain("parentId");
});

test("a policy that refuses some branches needs to know which one this is", () => {
	const strict = app(({ isDefault, isProtected }) => {
		if (isDefault && !isProtected) throw new Error("protect the default");
		return {};
	});
	expect(missing(strict)).toEqual(["isDefault", "isProtected"]);
	const branch = {
		id: "br-one",
		name: "pr",
		isDefault: false,
		isProtected: false,
	};
	expect(resolve(strict, { branch, unknown: [] }).api).toEqual([
		neonUrl("api"),
	]);
});

test("a policy that fails on its own is not a missing fact", () => {
	const broken = app(() => {
		throw new Error("broken policy");
	});
	expect(() => resolve(broken)).toThrow("broken policy");
});
