import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { twoFactor } from "better-auth/plugins/two-factor";
import { describe, expect, test } from "vitest";
import { NEON_AUTH_COOKIE_PREFIX } from "../constants";
import {
	extractNeonAuthCookies,
	parseSetCookies,
	serializeSetCookie,
} from "./cookies";

const roundTrip = (header: string) => {
	const [cookie] = parseSetCookies(header);
	return { cookie, serialized: serializeSetCookie(cookie) };
};

describe("Max-Age handling", () => {
	test("keeps a numeric Max-Age", () => {
		const { cookie, serialized } = roundTrip("a=b; Max-Age=3600");
		expect(cookie.maxAge).toBe(3600);
		expect(serialized).toContain("Max-Age=3600");
	});

	test("omits a non-numeric Max-Age instead of serializing NaN", () => {
		const { cookie, serialized } = roundTrip("a=b; Max-Age=soon");
		expect(cookie.maxAge).toBeUndefined();
		expect(serialized).not.toMatch(/Max-Age/i);
		expect(serialized).not.toContain("NaN");
	});

	test("preserves Max-Age=0 so sign-out can expire the cookie", () => {
		const { cookie, serialized } = roundTrip("a=b; Max-Age=0");
		expect(cookie.maxAge).toBe(0);
		expect(serialized).toContain("Max-Age=0");
	});
});

describe("two-factor cookies", () => {
	test("Better Auth prefixes challenge and trusted-device cookies for the proxy filter", async () => {
		const auth = betterAuth({
			baseURL: "https://auth.example.com",
			secret: "test-secret-at-least-32-characters-long!",
			database: memoryAdapter({}),
			advanced: { cookiePrefix: "neon-auth", useSecureCookies: true },
			plugins: [twoFactor({ otpOptions: { sendOTP: async () => {} } })],
		});
		const context = await auth.$context;
		const cookieNames = ["two_factor", "trust_device"].map(
			(name) => context.createAuthCookie(name).name,
		);

		expect(cookieNames).toEqual([
			`${NEON_AUTH_COOKIE_PREFIX}.two_factor`,
			`${NEON_AUTH_COOKIE_PREFIX}.trust_device`,
		]);
		const forwarded = extractNeonAuthCookies(
			cookieNames.map((name) => `${name}=value`).join("; "),
		);
		expect(forwarded).toBe(
			`${cookieNames[0]}=value; ${cookieNames[1]}=value`,
		);
	});
});
