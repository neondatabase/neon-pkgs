import {
	Config,
	Context,
	Data,
	Effect,
	ErrorReporter,
	Layer,
	Schema,
} from "effect";
import { HttpServerRequest } from "effect/http";
import { HttpApiError, HttpApiMiddleware } from "effect/http-api";
import { createRemoteJWKSet, errors, jwtVerify } from "jose";

export const User = Schema.Struct({
	id: Schema.String,
	email: Schema.String,
	/** Missing when the bearer token does not say it, so compare it with `true`. */
	emailVerified: Schema.optionalKey(Schema.Boolean),
	name: Schema.String,
});
export type User = typeof User.Type;

/** The user who made the request. `Authenticated` provides it to a handler. */
export class CurrentUser extends Context.Service<CurrentUser, User>()(
	"@neon/auth/effect/CurrentUser",
) {}

/**
 * The request was made for another user than the one who is signed in, by its header
 * `x-expected-user-id`. The page should load again.
 */
export class WrongUser extends Schema.Error<WrongUser>(
	"@neon/auth/effect/WrongUser",
)({ _tag: Schema.tag("WrongUser") }, { httpApiStatus: 412 }) {
	override readonly [ErrorReporter.ignore] = true;
}

/**
 * Middleware for the endpoints of an `HttpApi` that need a signed-in user. It answers 401
 * without one, 403 for a write from an origin that is not allowed, 412 when the request was
 * made for another user, and 503 when Neon Auth cannot be reached.
 *
 * `Auth.layer` implements it with the session cookie and `Authenticated.layerToken` with a
 * bearer token.
 */
export class Authenticated extends HttpApiMiddleware.Service<
	Authenticated,
	{ provides: CurrentUser }
>()("@neon/auth/effect/Authenticated", {
	error: [
		HttpApiError.Unauthorized,
		HttpApiError.Forbidden,
		WrongUser,
		HttpApiError.ServiceUnavailable,
	],
}) {
	/**
	 * Accepts the short-lived token that `GET /api/auth/token` issues, sent as
	 * `Authorization: Bearer <token>`. Use it in a Function that does not receive the session
	 * cookie. Reads `NEON_AUTH_BASE_URL` and `NEON_AUTH_JWKS_URL`.
	 */
	static readonly layerToken: Layer.Layer<Authenticated, Config.ConfigError> =
		Layer.effect(
			Authenticated,
			Effect.gen(function* () {
				const { origin } = yield* Config.URL("NEON_AUTH_BASE_URL");
				const keys = createRemoteJWKSet(
					yield* Config.URL("NEON_AUTH_JWKS_URL"),
				);
				const verify = (token: string) =>
					Effect.tryPromise({
						try: () =>
							jwtVerify(token, keys, {
								algorithms: ["EdDSA"],
								audience: origin,
								issuer: origin,
								requiredClaims: ["exp", "sub"],
							}),
						catch: (cause) => new TokenError({ cause }),
					}).pipe(
						Effect.map(({ payload }) => payload),
						// A rejected token is an answer, so it does not mark the span as failed.
						Effect.catchIf(isRejected, () =>
							Effect.succeed(undefined),
						),
						Effect.withSpan("auth.verifyToken"),
						Effect.tapError(({ cause }) =>
							Effect.logError(
								"Could not read the Neon Auth keys",
								cause,
							),
						),
						Effect.mapError(
							() => new HttpApiError.ServiceUnavailable(),
						),
						Effect.flatMap((payload) =>
							Schema.decodeUnknownEffect(User)({
								...payload,
								id: payload?.sub,
							}).pipe(
								Effect.mapError(
									() => new HttpApiError.Unauthorized(),
								),
							),
						),
					);
				return (handler) =>
					Effect.gen(function* () {
						const { headers } =
							yield* HttpServerRequest.HttpServerRequest;
						const token = /^Bearer (\S+)$/i.exec(
							headers.authorization ?? "",
						)?.[1];
						if (token === undefined)
							return yield* new HttpApiError.Unauthorized();
						const user = yield* verify(token);
						return yield* provideUser(handler, user);
					});
			}),
		);
}

/** Every other error means the keys could not be fetched, which says nothing about the token. */
const REJECTED_TOKEN_CODES = new Set([
	errors.JOSEAlgNotAllowed.code,
	errors.JOSENotSupported.code,
	errors.JWKSMultipleMatchingKeys.code,
	errors.JWKSNoMatchingKey.code,
	errors.JWSInvalid.code,
	errors.JWSSignatureVerificationFailed.code,
	errors.JWTClaimValidationFailed.code,
	errors.JWTExpired.code,
	errors.JWTInvalid.code,
]);

class TokenError extends Data.TaggedError("TokenError")<{
	readonly cause: unknown;
}> {}

const isRejected = ({ cause }: TokenError) =>
	cause instanceof errors.JOSEError && REJECTED_TOKEN_CODES.has(cause.code);

/** Neon removes `x-neon-*` headers from requests to a deployed Function. */
const EXPECTED_USER_HEADER = "x-expected-user-id";

/** Runs `handler` as `user`, unless the request was made for someone else. */
export const provideUser = Effect.fnUntraced(function* <A, E, R>(
	handler: Effect.Effect<A, E, R>,
	user: User,
) {
	const { headers } = yield* HttpServerRequest.HttpServerRequest;
	const expected = headers[EXPECTED_USER_HEADER];
	if (expected !== undefined && expected !== user.id) {
		return yield* new WrongUser();
	}
	return yield* Effect.provideService(handler, CurrentUser, user);
});
