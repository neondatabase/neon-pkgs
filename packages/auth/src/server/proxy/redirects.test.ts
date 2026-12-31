import { once } from "node:events";
import { createServer, type RequestListener } from "node:http";
import { expect, onTestFinished, test } from "vitest";
import { handleAuthProxyRequest } from "./handler";

const APP = "https://app.example.com";

/** Starts an HTTP server in the place of Neon Auth and returns its base URL. */
async function neonAuth(listener: RequestListener) {
	const server = createServer(listener);
	onTestFinished(() => void server.close());
	await once(server.listen(0, "127.0.0.1"), "listening");
	const address = server.address();
	if (typeof address !== "object" || !address) throw new Error("No port");
	return `http://127.0.0.1:${address.port}/neondb/auth`;
}

const open = (baseUrl: string, path: string) =>
	handleAuthProxyRequest({
		request: new Request(`${APP}/api/auth/${path}`),
		path: path.split("?")[0],
		baseUrl,
		cookieSecret: "test-secret-at-least-32-characters-long!",
	});

const redirectTo = (location: string) =>
	neonAuth((_, response) => {
		response.writeHead(302, { location }).end();
	});

test.each([
	["a page of the app", `${APP}/dashboard`],
	["a path", "/dashboard?error=INVALID_TOKEN"],
	["another site", "https://accounts.example.com/login?state=a#top"],
])("returns a redirect to %s to the browser", async (_, location) => {
	const response = await open(
		await redirectTo(location),
		"verify-email?token=a",
	);
	expect(response.status).toBe(302);
	expect(response.headers.get("location")).toBe(location);
});

test("keeps the session cookies of a redirect", async () => {
	const session = {
		session: {
			id: "session-1",
			token: "token",
			userId: "user-1",
			createdAt: "2026-01-01T00:00:00.000Z",
			updatedAt: "2026-01-01T00:00:00.000Z",
			expiresAt: "2099-01-01T00:00:00.000Z",
		},
		user: {
			id: "user-1",
			email: "ana@example.com",
			emailVerified: true,
			name: "Ana",
			createdAt: "2026-01-01T00:00:00.000Z",
			updatedAt: "2026-01-01T00:00:00.000Z",
		},
	};
	const baseUrl = await neonAuth((request, response) => {
		if (request.url?.endsWith("/get-session")) {
			response
				.writeHead(200, { "content-type": "application/json" })
				.end(JSON.stringify(session));
			return;
		}
		response
			.writeHead(302, {
				location: `${APP}/dashboard`,
				"set-cookie":
					"__Secure-neon-auth.session_token=token; Max-Age=604800; Path=/; HttpOnly; Secure; SameSite=None; Partitioned",
			})
			.end();
	});
	const response = await open(baseUrl, "verify-email?token=a");
	expect(response.status).toBe(302);
	const cookies = response.headers.getSetCookie();
	expect(cookies.map((cookie) => cookie.split("=")[0])).toEqual([
		"__Secure-neon-auth.session_token",
		"__Secure-neon-auth.local.session_data",
	]);
	for (const cookie of cookies) expect(cookie).toContain("SameSite=Lax");
});

test.each([
	["/reset?token=a#form", "/reset?token=a#form"],
	["//reset?token=a", "/reset?token=a"],
])("sends a callback path that Neon Auth resolved to %s on its own host to the app", async (path, expected) => {
	const baseUrl = await neonAuth((request, response) => {
		const location = `http://${request.headers.host}${path}`;
		response.writeHead(302, { location }).end();
	});
	const response = await open(baseUrl, "reset-password/a?callbackURL=/reset");
	expect(response.status).toBe(302);
	expect(response.headers.get("location")).toBe(expected);
});

test("leaves a redirect to a page of Neon Auth as it is", async () => {
	const baseUrl = await neonAuth((request, response) => {
		const location = `http://${request.headers.host}/neondb/auth/error?error=state_mismatch`;
		response.writeHead(302, { location }).end();
	});
	const response = await open(baseUrl, "callback/google");
	expect(response.headers.get("location")).toBe(
		`${baseUrl}/error?error=state_mismatch`,
	);
});

test("leaves a redirect to a page of Neon Auth as it is when baseUrl ends with a slash", async () => {
	const baseUrl = await neonAuth((request, response) => {
		const location = `http://${request.headers.host}/neondb/auth/error?error=state_mismatch`;
		response.writeHead(302, { location }).end();
	});
	const response = await open(`${baseUrl}/`, "callback/google");
	expect(response.headers.get("location")).toBe(
		`${baseUrl}/error?error=state_mismatch`,
	);
});

test("adds no location to a response that is not a redirect", async () => {
	const baseUrl = await neonAuth((_, response) => {
		response.writeHead(200, { location: "/dashboard" }).end("{}");
	});
	const response = await open(baseUrl, "sign-in/email");
	expect([response.status, response.headers.get("location")]).toEqual([
		200,
		null,
	]);
});
