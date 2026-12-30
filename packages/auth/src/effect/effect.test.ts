import { once } from "node:events";
import { createServer } from "node:http";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { expect, onTestFinished, test } from "vitest";
import { cookieApi, tokenApi } from "./test-api";

const origin = "https://app.example.com";
// `fetch` refuses this port, so a request that gets as far as Neon Auth answers 503.
const config = {
	NEON_AUTH_BASE_URL: "http://127.0.0.1:9/neondb/auth",
	NEON_AUTH_JWKS_URL: "http://127.0.0.1:9/neondb/auth/.well-known/jwks.json",
	NEON_AUTH_COOKIE_SECRET: "0123456789abcdef0123456789abcdef",
};
const cookie = "__Secure-neon-auth.session_token=abc.def";
const request = (path: string, init?: RequestInit) =>
	new Request(`https://api.example.com${path}`, init);

test("a request without a session cookie answers 401 without asking Neon Auth", async () => {
	const { handler } = cookieApi(config, { origins: [origin] });
	expect((await handler(request("/me"))).status).toBe(401);
	const other = request("/me", { headers: { cookie: "theme=dark" } });
	expect((await handler(other)).status).toBe(401);
});

test("a write with the session cookie needs an allowed origin", async () => {
	const { handler } = cookieApi(config, { origins: [origin] });
	const write = (headers: Record<string, string>) =>
		handler(
			request("/me", { method: "POST", headers: { cookie, ...headers } }),
		);
	expect((await write({})).status).toBe(403);
	expect((await write({ origin: "https://other.example.com" })).status).toBe(
		403,
	);
	expect((await write({ origin: `${origin}.evil.com` })).status).toBe(403);
	expect((await write({ origin })).status).toBe(503);
});

test("the Auth routes refuse a write from another origin", async () => {
	const { handler } = cookieApi(config, { origins: [origin] });
	const signOut = request("/api/auth/sign-out", {
		method: "POST",
		headers: { cookie, origin: "https://other.example.com" },
	});
	expect((await handler(signOut)).status).toBe(403);
});

test("the Auth routes refuse a path that leaves the Neon Auth API", async () => {
	const { handler } = cookieApi(config, { origins: [origin] });
	for (const path of ["..%2f..%2fother/auth/token", "token%3Fa", "a%5Cb"]) {
		const response = await handler(request(`/api/auth/${path}`));
		expect(response.status).toBe(404);
	}
});

test("a missing or malformed bearer token answers 401 without fetching the keys", async () => {
	const { handler } = tokenApi(config);
	expect((await handler(request("/me"))).status).toBe(401);
	for (const authorization of ["Basic abc", "Bearer", "Bearer not-a-token"]) {
		const response = await handler(
			request("/me", { headers: { authorization } }),
		);
		expect(response.status).toBe(401);
	}
});

test("a token answers 503 while the keys cannot be fetched", async () => {
	const { handler } = tokenApi(config);
	const part = (value: unknown) =>
		Buffer.from(JSON.stringify(value)).toString("base64url");
	const token = [part({ alg: "EdDSA", kid: "a" }), part({}), "AAAA"].join(
		".",
	);
	const response = await handler(
		request("/me", { headers: { authorization: `Bearer ${token}` } }),
	);
	expect(response.status).toBe(503);
});

test("a token says whether the email is verified, or the user has no emailVerified", async () => {
	const { privateKey, publicKey } = await generateKeyPair("EdDSA");
	const keys = JSON.stringify({ keys: [await exportJWK(publicKey)] });
	const server = createServer((_, response) => response.end(keys));
	onTestFinished(() => void server.close());
	await once(server.listen(0, "127.0.0.1"), "listening");
	const address = server.address();
	if (typeof address !== "object" || !address) throw new Error("No port");
	const origin = `http://127.0.0.1:${address.port}`;
	const { handler } = tokenApi({
		NEON_AUTH_BASE_URL: `${origin}/neondb/auth`,
		NEON_AUTH_JWKS_URL: `${origin}/jwks.json`,
	});
	const read = async (claims: Record<string, unknown>) => {
		const user = { email: "ana@example.com", name: "Ana", ...claims };
		const token = await new SignJWT(user)
			.setProtectedHeader({ alg: "EdDSA" })
			.setSubject("user-1")
			.setIssuer(origin)
			.setAudience(origin)
			.setExpirationTime("1m")
			.sign(privateKey);
		const headers = { authorization: `Bearer ${token}` };
		return (await handler(request("/me/verified", { headers }))).json();
	};
	expect(await read({ emailVerified: true })).toEqual({ value: true });
	expect(await read({ emailVerified: false })).toEqual({ value: false });
	expect(await read({})).toEqual({});
});

test.each([
	"https://app.example.com/",
	"app.example.com",
	"*",
])("%s is refused as an origin", async (invalid) => {
	const { handler } = cookieApi(config, { origins: [invalid] });
	await expect(handler(request("/me"))).rejects.toThrow("is not an origin");
});

test("a short cookie secret names its variable and does not print it", async () => {
	const { handler } = cookieApi(
		{ ...config, NEON_AUTH_COOKIE_SECRET: "too-short" },
		{ origins: [origin] },
	);
	const failure = await handler(request("/me")).catch(String);
	expect(failure).toContain("NEON_AUTH_COOKIE_SECRET");
	expect(failure).not.toContain("too-short");
});
