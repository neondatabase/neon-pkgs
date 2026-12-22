import { Config, Context, Effect, Layer, Redacted, Schema } from "effect";
import {
	Cookies,
	HttpEffect,
	HttpRouter,
	HttpServerRequest,
	HttpServerResponse,
} from "effect/http";
import { HttpApiError } from "effect/http-api";
import {
	extractNeonAuthCookies,
	handleAuthProxyRequest,
	NEON_AUTH_SESSION_COOKIE_NAME,
	parseCookieValue,
} from "@/server";
import { Authenticated, provideUser, User } from "./authenticated";

export interface AuthOptions {
	/**
	 * Origins of the pages that may use the session cookie, such as
	 * `https://app.example.com`. A request from another one cannot change state.
	 */
	origins: readonly string[];
	/** Shares the session cookie with the subdomains of this domain. */
	cookieDomain?: string;
}

const BASE_PATH = "/api/auth";
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** The path below `/api/auth`, or nothing when Neon Auth could read it as a path outside its API. */
const authPath = (url: string) => {
	const { pathname } = new URL(url);
	if (!pathname.startsWith(`${BASE_PATH}/`)) return;
	if (/%(2f|5c|3f|23)/i.test(pathname)) return;
	return pathname.slice(BASE_PATH.length + 1);
};

const CookieSecret = Schema.Redacted(
	Schema.String.check(Schema.isMinLength(32)),
);
const Session = Schema.NullOr(Schema.Struct({ user: Schema.NullOr(User) }));

const make = Effect.fnUntraced(function* ({
	origins,
	cookieDomain,
}: AuthOptions) {
	for (const origin of origins) {
		if (!URL.canParse(origin) || new URL(origin).origin !== origin) {
			return yield* Effect.die(
				new TypeError(
					`Auth.layer: ${JSON.stringify(origin)} is not an origin. Use a scheme and host without a path, such as "https://app.example.com".`,
				),
			);
		}
	}
	const { href } = yield* Config.URL("NEON_AUTH_BASE_URL");
	const secret = yield* Config.schema(
		CookieSecret,
		"NEON_AUTH_COOKIE_SECRET",
	);

	const send = (request: Request, path: string) =>
		Effect.promise(() =>
			handleAuthProxyRequest({
				request,
				path,
				baseUrl: href.replace(/\/$/, ""),
				cookieSecret: Redacted.value(secret),
				domain: cookieDomain,
			}),
		);

	const checkOrigin = Effect.fnUntraced(function* (request: Request) {
		if (SAFE_METHODS.has(request.method)) return;
		const origin = request.headers.get("origin");
		if (origin === null || !origins.includes(origin)) {
			yield* Effect.logWarning(
				"Refused a write from an origin that is not in the origins of Auth.layer",
				{ origin },
			);
			return yield* new HttpApiError.Forbidden();
		}
	});

	return {
		/** Sends a request under `/api/auth` to Neon Auth and returns its response. */
		proxy: Effect.fnUntraced(function* (request: Request) {
			yield* checkOrigin(request);
			const path = authPath(request.url);
			if (path === undefined) return new Response(null, { status: 404 });
			const response = yield* send(request, path).pipe(
				Effect.withSpan("auth.proxy"),
			);
			// The body can be a session or a token.
			response.headers.set("cache-control", "no-store");
			return response;
		}),

		/** Finds the user of the session cookie, with the cookies that refresh the session. */
		session: Effect.fnUntraced(function* (request: Request) {
			const cookie = extractNeonAuthCookies(request.headers);
			if (
				parseCookieValue(cookie, NEON_AUTH_SESSION_COOKIE_NAME) === null
			) {
				return yield* new HttpApiError.Unauthorized();
			}
			yield* checkOrigin(request);

			const response = yield* send(
				new Request(new URL(`${BASE_PATH}/get-session`, request.url), {
					headers: { cookie },
				}),
				"get-session",
			).pipe(Effect.withSpan("auth.session"));
			if (response.status === 401)
				return yield* new HttpApiError.Unauthorized();
			if (!response.ok) {
				yield* Effect.logError("Neon Auth did not return the session", {
					status: response.status,
				});
				return yield* new HttpApiError.ServiceUnavailable();
			}
			const session = yield* Effect.tryPromise(() =>
				response.json(),
			).pipe(
				Effect.flatMap(Schema.decodeUnknownEffect(Session)),
				Effect.tapError((error) =>
					Effect.logError(
						"Neon Auth returned an unknown session",
						error,
					),
				),
				Effect.mapError(() => new HttpApiError.ServiceUnavailable()),
			);
			const user = session?.user;
			if (!user) return yield* new HttpApiError.Unauthorized();
			return { user, setCookie: response.headers.getSetCookie() };
		}),
	};
});

/** Neon Auth sessions, kept in a cookie on the origin of this Function. */
export class Auth extends Context.Service<
	Auth,
	Effect.Success<ReturnType<typeof make>>
>()("@neon/auth/effect/Auth") {
	/**
	 * Provides `Auth`, and `Authenticated` backed by the session cookie. Reads
	 * `NEON_AUTH_BASE_URL` and `NEON_AUTH_COOKIE_SECRET`, which needs 32 characters or more.
	 */
	static readonly layer = (
		options: AuthOptions,
	): Layer.Layer<Auth | Authenticated, Config.ConfigError> =>
		Layer.effect(
			Authenticated,
			Effect.gen(function* () {
				const auth = yield* Auth;
				return (handler) =>
					Effect.gen(function* () {
						const request = yield* webRequest;
						const { user, setCookie } =
							yield* auth.session(request);
						if (setCookie.length > 0) {
							const cookies = Cookies.fromSetCookie(setCookie);
							yield* HttpEffect.appendPreResponseHandler(
								(_, response) =>
									Effect.succeed(
										HttpServerResponse.mergeCookies(
											response,
											cookies,
										),
									),
							);
						}
						return yield* provideUser(handler, user);
					});
			}),
		).pipe(Layer.provideMerge(Layer.effect(Auth, make(options))));

	/**
	 * Serves the Neon Auth API under `/api/auth`, for sign-up, sign-in, sign-out and
	 * `GET /api/auth/token`. Merge it with your handlers.
	 */
	static readonly routes: Layer.Layer<
		never,
		never,
		Auth | HttpRouter.HttpRouter
	> = HttpRouter.use((router) =>
		Effect.gen(function* () {
			const auth = yield* Auth;
			yield* router.add(
				"*",
				`${BASE_PATH}/*`,
				webRequest.pipe(
					Effect.flatMap(auth.proxy),
					Effect.map(HttpServerResponse.fromWeb),
					Effect.catchTag("Forbidden", () =>
						Effect.succeed(
							HttpServerResponse.empty({ status: 403 }),
						),
					),
				),
			);
		}),
	);
}

const webRequest = Effect.flatMap(
	HttpServerRequest.HttpServerRequest,
	(request) => Effect.orDie(HttpServerRequest.toWeb(request)),
);
