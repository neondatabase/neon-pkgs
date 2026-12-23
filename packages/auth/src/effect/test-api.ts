import { ConfigProvider, Effect, Layer, Schema } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import {
	HttpApi,
	HttpApiBuilder,
	HttpApiEndpoint,
	HttpApiGroup,
} from "effect/http-api";
import { Auth, Authenticated, type AuthOptions, CurrentUser } from "./index";

const api = HttpApi.make("test").add(
	HttpApiGroup.make("me")
		.add(
			HttpApiEndpoint.get("read", "/me", { success: Schema.String }),
			HttpApiEndpoint.post("write", "/me", { success: Schema.String }),
			HttpApiEndpoint.get("verified", "/me/verified", {
				success: Schema.Struct({
					value: Schema.optionalKey(Schema.Boolean),
				}),
			}),
		)
		.middleware(Authenticated),
);
const email = Effect.map(CurrentUser, (user) => user.email);
const app = HttpApiBuilder.layer(api).pipe(
	Layer.provide(
		HttpApiBuilder.group(api, "me", (handlers) =>
			handlers
				.handle("read", () => email)
				.handle("write", () => email)
				.handle("verified", () =>
					Effect.map(CurrentUser, ({ emailVerified }) =>
						emailVerified === undefined
							? {}
							: { value: emailVerified },
					),
				),
		),
	),
	Layer.provide(HttpServer.layerServices),
);

const configLayer = (config: Record<string, string>) =>
	ConfigProvider.layer(ConfigProvider.fromEnvRecord(config));

/** An API that receives the session cookie and serves the Auth routes. */
export const cookieApi = (
	config: Record<string, string>,
	options: AuthOptions,
) =>
	HttpRouter.toWebHandler(
		Layer.merge(app, Auth.routes).pipe(
			Layer.provide(Auth.layer(options)),
			Layer.provide(configLayer(config)),
		),
		{ disableLogger: true },
	);

/** An API that only receives bearer tokens. */
export const tokenApi = (config: Record<string, string>) =>
	HttpRouter.toWebHandler(
		app.pipe(
			Layer.provide(Authenticated.layerToken),
			Layer.provide(configLayer(config)),
		),
		{ disableLogger: true },
	);
