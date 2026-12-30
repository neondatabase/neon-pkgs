import { Schema } from "effect";
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from "effect/http-api";

export const api = HttpApi.make("app").add(
	HttpApiGroup.make("notes").add(
		HttpApiEndpoint.get("find", "/api/notes/:id", {
			params: { id: Schema.String },
			success: Schema.Struct({
				title: Schema.String,
				cookie: Schema.String,
			}),
		}),
	),
);
