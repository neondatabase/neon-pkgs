import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { BetterAuthReactAdapter } from "../adapters/better-auth-react/better-auth-react-adapter";
import { BetterAuthVanillaAdapter } from "../adapters/better-auth-vanilla/better-auth-vanilla-adapter";
import { SupabaseAuthAdapter } from "../adapters/supabase/supabase-adapter";
import { NeonAuthAdapterCore } from "../core/adapter-core";
import { createInternalNeonAuth } from "../neon-auth";
import type { BetterAuthInstance } from "../types";
import {
	BETTER_AUTH_VERSION,
	floorOfRange,
	SUPPORTED_SPECIFIER,
} from "./better-auth-version";

class TestAdapter extends NeonAuthAdapterCore {
	getBetterAuthInstance(): BetterAuthInstance {
		return {} as BetterAuthInstance;
	}

	getCustomFetchImpl() {
		const fetchOptions = this.betterAuthOptions.fetchOptions as {
			customFetchImpl: (
				url: string | URL | Request,
				init?: RequestInit,
			) => Promise<Response>;
		};
		return fetchOptions.customFetchImpl;
	}
}

const here = path.dirname(fileURLToPath(import.meta.url));
const readJson = (relativePath: string) =>
	JSON.parse(
		readFileSync(path.resolve(here, relativePath), "utf8"),
	) as Record<string, unknown>;

// The Neon Auth server parses `betterAuthVersion` with /^(\d+)\.(\d+)/ and
// treats anything it rejects as a legacy SDK, so the pin must be bare.
function isModernBetterAuth(version?: unknown): boolean {
	if (typeof version !== "string") return false;
	const m = /^(\d+)\.(\d+)/.exec(version);
	if (!m) return false;
	const major = Number(m[1]);
	const minor = Number(m[2]);
	return major > 1 || (major === 1 && minor >= 7);
}

describe("X-Neon-Client-Info sent by the auth adapter", () => {
	const originalFetch = globalThis.fetch;
	let fetchMock: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		fetchMock = vi
			.fn()
			.mockResolvedValue(new Response("{}", { status: 200 }));
		globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;
	});

	afterEach(() => {
		globalThis.fetch = originalFetch;
	});

	async function captureClientInfo(): Promise<Record<string, unknown>> {
		const adapter = new TestAdapter({
			baseURL: "https://auth.example.com",
		});
		await adapter.getCustomFetchImpl()(
			"https://auth.example.com/api/auth/get-session",
		);
		const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
		const raw = new Headers(init.headers).get("X-Neon-Client-Info");
		expect(raw).toBeTruthy();
		return JSON.parse(raw as string);
	}

	test("identifies the SDK and carries a bare better-auth version", async () => {
		const info = await captureClientInfo();

		expect(info.sdk).toBe("@neon/auth");
		expect(info.betterAuthVersion).toMatch(/^\d+\.\d+\.\d+$/);
		expect(info.betterAuthVersion).toBe(BETTER_AUTH_VERSION);
	});

	test("omits adapter when the core is used without one", async () => {
		const info = await captureClientInfo();
		expect("adapter" in info).toBe(false);
	});

	test("is classified as modern by the server gate", async () => {
		const info = await captureClientInfo();
		expect(isModernBetterAuth(info.betterAuthVersion)).toBe(true);
	});

	test("gate rejects range-prefixed and missing versions", () => {
		expect(isModernBetterAuth("^1.7.6")).toBe(false);
		expect(isModernBetterAuth("~1.7.6")).toBe(false);
		expect(isModernBetterAuth("v1.7.6")).toBe(false);
		expect(isModernBetterAuth()).toBe(false);
		expect(isModernBetterAuth("1.6.23")).toBe(false);
		expect(isModernBetterAuth("1.7.6")).toBe(true);
	});

	test("declares better-auth as a ~ range and reports its floor", () => {
		const pkg = readJson("../../package.json") as {
			dependencies: Record<string, string>;
		};
		const specifier = pkg.dependencies["better-auth"] as string;
		expect(specifier).toMatch(/^~\d+\.\d+\.\d+$/);
		expect(specifier).toMatch(SUPPORTED_SPECIFIER);
		expect(BETTER_AUTH_VERSION).toBe(specifier.replace(/^[~=]/, ""));
	});

	test("shares major.minor with the better-auth installed on disk", () => {
		// better-auth does not export ./package.json, so read it directly.
		const installed = readJson(
			"../../node_modules/better-auth/package.json",
		) as { version: string };
		const majorMinor = (v: string) => v.split(".").slice(0, 2).join(".");
		expect(majorMinor(BETTER_AUTH_VERSION)).toBe(
			majorMinor(installed.version),
		);
	});
});

describe("X-Neon-Client-Info adapter field", () => {
	const originalFetch = globalThis.fetch;
	let fetchMock: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		fetchMock = vi.fn(async () => Response.json({}, { status: 200 }));
		globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;
	});

	afterEach(() => {
		globalThis.fetch = originalFetch;
	});

	async function sentClientInfo(
		config: Parameters<typeof createInternalNeonAuth>[1],
	) {
		const auth = createInternalNeonAuth(
			"https://auth.example.com/api/auth",
			config,
		);
		await auth.getJWTToken().catch(() => null);
		const [, init] = fetchMock.mock.calls[0] as [unknown, RequestInit];
		const header = new Headers(init.headers).get("X-Neon-Client-Info");
		return JSON.parse(header as string);
	}

	test.each([
		["supabase", SupabaseAuthAdapter()],
		["better-auth-vanilla", BetterAuthVanillaAdapter()],
		["better-auth-react", BetterAuthReactAdapter()],
	] as const)("reports %s", async (name, adapter) => {
		const info = await sentClientInfo({ adapter } as never);
		expect(info.adapter).toBe(name);
		expect(info.sdk).toBe("@neon/auth");
	});

	test("reports the default adapter when none is configured", async () => {
		const info = await sentClientInfo(undefined);
		expect(info.adapter).toBe("better-auth-vanilla");
	});
});

describe("floorOfRange", () => {
	test.each([
		["~1.7.16", "1.7.16"],
		["=1.7.16", "1.7.16"],
		["1.7.16", "1.7.16"],
	])("%s -> %s", (range, floor) => {
		expect(floorOfRange(range)).toBe(floor);
	});

	test.each([
		"1.7",
		"~1.7.x",
		">=1.7.16",
		"^1.7.16",
		"^1.7",
		">=1.7.16 <1.8",
		"1.7.16 - 1.8.0",
		"~1.7.16 || ~1.8.0",
		"1.x",
		"*",
		"~~1.7.16",
		"1.7.16-beta.1",
		"1.7.16+build.5",
		" 1.7.16",
		"latest",
		"",
	])("throws for %j", (range) => {
		expect(() => floorOfRange(range)).toThrow();
	});
});

describe("floorOfRange with a missing dependency", () => {
	test("throws the descriptive error instead of a TypeError", () => {
		expect(() => floorOfRange(undefined as never)).toThrow(
			/Cannot derive a bare x\.y\.z better-auth version/,
		);
	});
});
