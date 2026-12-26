import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
} from "vitest";
import { createAuthClient } from "../neon-auth";
import {
	APP_ORIGIN,
	type LocalBetterAuth,
	startLocalBetterAuth,
} from "../test/local-better-auth";
import { createAuthServer } from "./client-factory";

let auth: LocalBetterAuth;
const cookies = new Set<string>();

beforeAll(async () => {
	auth = await startLocalBetterAuth();
});
afterAll(() => auth.close());
beforeEach(() => cookies.clear());

const server = () =>
	createAuthServer({
		baseUrl: auth.authUrl,
		cookieSecret: "test-secret-at-least-32-characters-long!",
		context: () => ({
			getCookies: () => "",
			setCookie: (name) => void cookies.add(name),
			getHeader: () => null,
			getOrigin: () => APP_ORIGIN,
			getFramework: () => "test",
		}),
	});

let users = 0;
const newEmail = () => `user-${++users}@example.com`;

async function signUp() {
	const email = newEmail();
	const { error } = await server().signUp.email({
		email,
		name: "Ana",
		password: "correct-horse-9",
	});
	expect(error).toBeNull();
	cookies.clear();
	return email;
}

async function magicLinkToken() {
	const email = newEmail();
	const { error } = await server().signIn.magicLink({ email });
	expect(error).toBeNull();
	return { email, token: auth.mailedToken(email) };
}

const SESSION_COOKIES = [
	"__Secure-neon-auth.session_token",
	"__Secure-neon-auth.local.session_data",
];

describe.each([
	["no callbackURL", {}],
	["a relative callbackURL", { callbackURL: "/dashboard" }],
	["an absolute callbackURL", { callbackURL: `${APP_ORIGIN}/dashboard` }],
	[
		"a callbackURL that has an error parameter",
		{ callbackURL: "/dashboard?error=INVALID_TOKEN" },
	],
])("with %s", (_, callback) => {
	test("auth.verifyEmail succeeds and signs the user in", async () => {
		const token = auth.mailedToken(await signUp());
		const result = await server().verifyEmail({
			query: { token, ...callback },
		});
		expect(result).toEqual({
			data: { status: true, user: null },
			error: null,
		});
		expect([...cookies]).toEqual(SESSION_COOKIES);
	});

	test("auth.verifyEmail returns the error of an invalid or expired token", async () => {
		const verify = (token: string) =>
			server().verifyEmail({ query: { token, ...callback } });
		expect(await verify("invalid")).toEqual({
			data: null,
			error: {
				code: "bad_jwt",
				message: "Invalid or expired session token",
				status: 401,
				statusText: "Unauthorized",
			},
		});
		expect(await verify(await auth.expiredToken(newEmail()))).toEqual({
			data: null,
			error: {
				code: "bad_jwt",
				message: "Token expired",
				status: 401,
				statusText: "Unauthorized",
			},
		});
		expect(cookies.size).toBe(0);
	});

	test("auth.magicLink.verify returns the user and signs them in", async () => {
		const { email, token } = await magicLinkToken();
		const { data, error } = await server().magicLink.verify({
			query: { token, ...callback },
		});
		expect(error).toBeNull();
		expect(data?.user.email).toBe(email);
		expect([...cookies]).toEqual(SESSION_COOKIES);
	});

	test("auth.magicLink.verify returns the error of an invalid token", async () => {
		const { data, error } = await server().magicLink.verify({
			query: { token: "invalid", ...callback },
		});
		expect(data).toBeNull();
		expect(error).toMatchObject({ code: "bad_jwt", status: 401 });
	});

	test("a client in Node.js gets the result of verifyEmail", async () => {
		const client = createAuthClient(auth.authUrl);
		const verify = (token: string) =>
			client.verifyEmail(
				{ query: { token, ...callback } },
				{ headers: { origin: APP_ORIGIN } },
			);
		const { data } = await verify(auth.mailedToken(await signUp()));
		expect(data).toEqual({ status: true, user: null });
		await expect(verify("invalid")).rejects.toMatchObject({
			code: "bad_jwt",
			status: 401,
		});
	});
});

test("a client in Node.js gets the result of another link with a callbackURL", async () => {
	const email = await signUp();
	const { error } = await server().requestPasswordReset({
		email,
		redirectTo: "/reset",
	});
	expect(error).toBeNull();
	const open = (token: string) =>
		createAuthClient(auth.authUrl).$fetch(`/reset-password/${token}`, {
			query: { callbackURL: `${APP_ORIGIN}/reset?error=INVALID_TOKEN` },
		});
	expect(await open(auth.mailedToken(email))).toEqual({
		data: null,
		error: null,
	});
	await expect(open("invalid")).rejects.toMatchObject({ code: "bad_jwt" });
});
