import { Effect, Layer, Schema } from "effect";
import {
	HttpRouter,
	HttpServer,
	HttpServerRequest,
	HttpServerResponse,
} from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import { greeting } from "../server/greeting";
import { api } from "../shared/api";

const projects = HttpApiBuilder.group(api, "projects", (handlers) =>
	handlers
		.handle("create", ({ payload }) => Effect.succeed({ created: payload }))
		.handle("find", ({ params, query }) =>
			Effect.succeed({ id: params.id, ...query }),
		)
		.handle("remove", () => Effect.void)
		.handleRaw("watch", () => Effect.die("not used")),
);
const session = HttpApiBuilder.group(api, "session", (handlers) =>
	handlers.handle("whoami", ({ request: { headers } }) =>
		headers["x-fail"]
			? Effect.fail({ reason: "asked to" })
			: Effect.succeed({
					cookie: headers.cookie ?? "",
					trace: headers["x-trace"] ?? "",
					origin: headers.origin ?? "",
				}),
	),
);
const cors = HttpRouter.cors({
	allowedOrigins: [process.env.APP_ORIGIN ?? ""],
	allowedHeaders: ["content-type", "x-trace"],
	credentials: true,
});
const environment = HttpRouter.add(
	"GET",
	"/environment",
	Effect.sync(() =>
		HttpServerResponse.jsonUnsafe({
			branch: process.env.NEON_BRANCH_ID,
			database: process.env.DATABASE_URL,
			greeting: `${greeting}, ${process.env.GREETING}`,
			origin: process.env.APP_ORIGIN,
			ports: process.env.NEON_DEV_FUNCTION_PORTS,
		}),
	),
);

/** Who is signed in, and for how long a token is valid. Everyone is, until a test says so. */
let signedIn: { user: string | null; lifetime: number } | undefined;
let issuedTokens = 0;

const signIn = HttpRouter.add(
	"PUT",
	"/test/session",
	Effect.gen(function* () {
		signedIn = yield* HttpServerRequest.schemaBodyJson(
			Schema.Struct({
				user: Schema.NullOr(Schema.String),
				lifetime: Schema.Number,
			}),
		);
		return HttpServerResponse.empty();
	}).pipe(Effect.orDie),
);
const encode = (value: unknown) =>
	Buffer.from(JSON.stringify(value)).toString("base64url");
const token = HttpRouter.add(
	"GET",
	"/api/auth/token",
	Effect.sync(() => {
		if (!signedIn?.user) {
			return HttpServerResponse.jsonUnsafe({}, { status: 401 });
		}
		// A clock that is a year behind the one of the client.
		const iat = Math.floor(Date.now() / 1000) - 31_536_000;
		const claims = {
			sub: signedIn.user,
			name: "Zoë",
			iat,
			exp: iat + signedIn.lifetime,
			jti: ++issuedTokens,
		};
		return HttpServerResponse.jsonUnsafe({
			token: `${encode({ alg: "none" })}.${encode(claims)}.`,
		});
	}),
);
/** Refuses a request that was made for somebody else. */
const checkUser = HttpRouter.middleware(
	(app) =>
		Effect.gen(function* () {
			const { headers } = yield* HttpServerRequest.HttpServerRequest;
			const expected = headers["x-expected-user-id"];
			if (!signedIn || expected === undefined) return yield* app;
			if (signedIn.user === null) {
				return HttpServerResponse.jsonUnsafe(
					{ _tag: "Unauthorized" },
					{ status: 401 },
				);
			}
			return expected === signedIn.user
				? yield* app
				: HttpServerResponse.jsonUnsafe(
						{ _tag: "WrongUser" },
						{ status: 412 },
					);
		}),
	{ global: true },
);

const { handler } = HttpRouter.toWebHandler(
	Layer.mergeAll(
		HttpApiBuilder.layer(api),
		cors,
		environment,
		signIn,
		token,
		checkUser,
	).pipe(
		Layer.provide([projects, session]),
		Layer.provide(HttpServer.layerServices),
	),
	{ disableLogger: true },
);
export default handler;
