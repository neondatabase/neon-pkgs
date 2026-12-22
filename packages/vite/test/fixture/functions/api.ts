import { Effect, Layer } from "effect";
import { HttpRouter, HttpServer, HttpServerResponse } from "effect/http";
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

const { handler } = HttpRouter.toWebHandler(
	Layer.mergeAll(HttpApiBuilder.layer(api), cors, environment).pipe(
		Layer.provide([projects, session]),
		Layer.provide(HttpServer.layerServices),
	),
	{ disableLogger: true },
);
export default handler;
