import { defineConfig } from "@hey-api/openapi-ts";
import { patchLogDescriptions } from "./scripts/log-descriptions.mjs";

export default defineConfig({
	input: "./spec/neon-openapi.json",
	output: {
		path: "./src/client",
		postProcess: [],
	},
	parser: {
		patch: {
			// The spec also lists the console's session cookies (`zenith`, `keycloak_token`)
			// as alternatives to the bearer key. The generated client applies every listed
			// scheme, so each request would carry the API key in those cookies too and call
			// the `auth` callback once per scheme. Drop the cookie schemes so the key goes
			// only in the `Authorization` header.
			input: (spec) => {
				patchLogDescriptions(spec);
				if (!("components" in spec)) {
					throw new Error("Expected an OpenAPI 3 spec");
				}
				const cookieSchemes = new Set(
					Object.entries(spec.components?.securitySchemes ?? {})
						.filter(
							([, scheme]) =>
								"in" in scheme && scheme.in === "cookie",
						)
						.map(([name]) => name),
				);
				spec.security = spec.security?.filter((requirement) =>
					Object.keys(requirement).every(
						(name) => !cookieSchemes.has(name),
					),
				);
			},
			// Neon's spec declares every operation's error response under the OpenAPI
			// `default` key. `@hey-api/openapi-ts` treats a `default` response as both a
			// success and an error, which leaks `GeneralError` into every `data` type
			// (e.g. `listProjects().data` would be `ProjectsResponse | GeneralError`).
			// Reclassify it as a `4XX` error response so it lands only on `error`.
			operations: (_method, _path, operation) => {
				const responses = operation.responses;
				if (!responses || !("default" in responses)) return;
				if (!("4XX" in responses)) {
					responses["4XX"] = responses.default;
				}
				delete responses.default;
			},
		},
	},
	plugins: ["@hey-api/client-fetch", "@hey-api/typescript", "@hey-api/sdk"],
});
