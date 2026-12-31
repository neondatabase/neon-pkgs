import { createServer } from "node:http";
import { oauthProvider } from "@better-auth/oauth-provider";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { createEmailVerificationToken } from "better-auth/api";
import { admin } from "better-auth/plugins/admin";
import { emailOTP } from "better-auth/plugins/email-otp";
import { jwt } from "better-auth/plugins/jwt";
import { magicLink } from "better-auth/plugins/magic-link";
import { organization } from "better-auth/plugins/organization";
import { phoneNumber } from "better-auth/plugins/phone-number";
import { twoFactor } from "better-auth/plugins/two-factor";
import { NEON_AUTH_JWKS_PATH } from "../server/endpoints";

export interface ReceivedRequest {
	method: string;
	path: string;
	query: URLSearchParams;
	body: unknown;
	status: number;
}

/** The app whose pages are allowed as a `callbackURL`. */
export const APP_ORIGIN = "https://app.example.com";

const SECRET = "test-secret-at-least-32-characters-long!";

export interface LocalBetterAuth {
	/** Base URL to hand to `createAuthClient` or `createAuthServer`. */
	authUrl: string;
	origin: string;
	received: ReceivedRequest[];
	last: () => ReceivedRequest;
	/** The token of the last link that was mailed to an address. */
	mailedToken: (email: string) => string;
	/** A verification token that has expired. */
	expiredToken: (email: string) => Promise<string>;
	close: () => Promise<void>;
}

/**
 * A real Better Auth server with the plugins Neon Auth serves, so tests observe
 * the requests the SDK sends and the routes that accept them.
 */
export async function startLocalBetterAuth(): Promise<LocalBetterAuth> {
	const received: ReceivedRequest[] = [];
	const mailed = new Map<string, string>();
	let origin = "";
	let handler: (request: Request) => Promise<Response> = async () =>
		new Response(null, { status: 503 });

	const server = createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(chunk);
		const raw = Buffer.concat(chunks);
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		const headers = new Headers();
		for (const [name, value] of Object.entries(req.headers)) {
			if (typeof value === "string") headers.set(name, value);
		}
		const response = await handler(
			new Request(`${origin}${url.pathname}${url.search}`, {
				method: req.method,
				headers,
				body: raw.length > 0 ? raw : undefined,
			}),
		);
		const text = raw.toString("utf8");
		received.push({
			method: req.method ?? "",
			path: url.pathname,
			query: url.searchParams,
			body:
				text && headers.get("content-type")?.includes("json")
					? JSON.parse(text)
					: undefined,
			status: response.status,
		});
		res.writeHead(response.status, {
			...Object.fromEntries(response.headers),
			"set-cookie": response.headers.getSetCookie(),
		});
		res.end(Buffer.from(await response.arrayBuffer()));
	});
	await new Promise<void>((resolve) =>
		server.listen(0, "127.0.0.1", resolve),
	);
	const address = server.address();
	if (!address || typeof address === "string") {
		throw new Error("the local Better Auth server has no TCP address");
	}
	origin = `http://127.0.0.1:${address.port}`;

	const auth = betterAuth({
		baseURL: origin,
		secret: SECRET,
		database: memoryAdapter(
			Object.fromEntries(
				[
					"user",
					"session",
					"account",
					"verification",
					"jwks",
					"organization",
					"member",
					"invitation",
					"oauthClient",
					"oauthAccessToken",
					"oauthRefreshToken",
					"oauthConsent",
					"twoFactor",
				].map((model) => [model, []]),
			),
		),
		trustedOrigins: [origin, APP_ORIGIN],
		advanced: { cookiePrefix: "neon-auth", useSecureCookies: true },
		emailAndPassword: {
			enabled: true,
			sendResetPassword: async ({ user, token }) => {
				mailed.set(user.email, token);
			},
		},
		emailVerification: {
			sendOnSignUp: true,
			autoSignInAfterVerification: true,
			sendVerificationEmail: async ({ user, token }) => {
				mailed.set(user.email, token);
			},
		},
		plugins: [
			admin(),
			organization(),
			magicLink({
				sendMagicLink: async ({ email, token }) => {
					mailed.set(email, token);
				},
			}),
			emailOTP({ sendVerificationOTP: async () => {} }),
			phoneNumber({ sendOTP: async () => {} }),
			twoFactor({ otpOptions: { sendOTP: async () => {} } }),
			jwt({ jwks: { jwksPath: NEON_AUTH_JWKS_PATH } }),
			oauthProvider({ loginPage: "/login", consentPage: "/consent" }),
		],
	});
	handler = auth.handler;

	return {
		authUrl: `${origin}/api/auth`,
		origin,
		received,
		last: () => {
			const request = received.at(-1);
			if (!request)
				throw new Error(
					"the local Better Auth server received no request",
				);
			return request;
		},
		mailedToken: (email) => {
			const token = mailed.get(email);
			if (!token) throw new Error(`no link was mailed to ${email}`);
			return token;
		},
		expiredToken: (email) =>
			createEmailVerificationToken(SECRET, email, undefined, -60),
		close: () =>
			new Promise<void>((resolve, reject) => {
				server.closeAllConnections();
				server.close((error) => (error ? reject(error) : resolve()));
			}),
	};
}
