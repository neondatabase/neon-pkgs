import { Effect, Layer } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import { api } from "../shared/api";

const notes = HttpApiBuilder.group(api, "notes", (handlers) =>
	handlers.handle("find", ({ params, request }) =>
		Effect.succeed({
			title: `Note ${params.id}`,
			cookie: request.headers.cookie ?? "none",
		}),
	),
);

export default HttpRouter.toWebHandler(
	HttpApiBuilder.layer(api).pipe(
		Layer.provide(notes),
		Layer.provide(HttpServer.layerServices),
	),
	{ disableLogger: true },
).handler;
