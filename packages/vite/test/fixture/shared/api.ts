import { Schema } from "effect";
import {
	HttpApi,
	HttpApiEndpoint,
	HttpApiGroup,
	HttpApiSchema,
} from "effect/http-api";

const ProjectId = Schema.String.pipe(Schema.brand("ProjectId"));
export const Project = Schema.Struct({
	id: ProjectId,
	name: Schema.String,
	due: Schema.Date,
	note: Schema.optional(Schema.String),
});

export const api = HttpApi.make("app").add(
	HttpApiGroup.make("projects").add(
		HttpApiEndpoint.post("create", "/projects", {
			payload: Schema.Array(Project),
			success: Schema.Struct({ created: Schema.Array(Project) }),
		}),
		HttpApiEndpoint.get("find", "/projects/:id", {
			params: { id: ProjectId },
			query: {
				tags: Schema.Array(Schema.String),
				limit: Schema.FiniteFromString,
			},
			success: Schema.Struct({
				id: Schema.String,
				tags: Schema.Array(Schema.String),
				limit: Schema.Number,
			}),
		}),
		HttpApiEndpoint.delete("remove", "/projects/:id", {
			params: { id: ProjectId },
		}),
		HttpApiEndpoint.get("watch", "/projects/watch/all", {
			success: HttpApiSchema.StreamUint8Array(),
		}),
	),
	HttpApiGroup.make("session", { topLevel: true }).add(
		HttpApiEndpoint.get("whoami", "/whoami", {
			success: Schema.Struct({
				cookie: Schema.String,
				trace: Schema.String,
				origin: Schema.String,
			}),
			error: Schema.Struct({ reason: Schema.String }).pipe(
				HttpApiSchema.status(409),
			),
		}),
	),
);
