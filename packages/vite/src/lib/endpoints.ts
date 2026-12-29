import { mkdir, rm } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import * as esbuild from "esbuild";
import type { Shape } from "../client/find-unknown-field.js";
import { type Ast, shapesOf } from "./shapes-of.js";

export type Endpoint =
	| {
			method: string;
			path: string;
			/** Left out when the payload goes into the query string. */
			payload?: {
				contentType: string;
				encoding: "FormUrlEncoded" | "Json" | "Multipart" | "Text";
				/** Only in development, for a payload in JSON. */
				shapes?: Shape[];
			};
	  }
	| { path: string; unsupported: string };

export interface EndpointManifest {
	endpoints: Record<string, Endpoint>;
	/** Every file the API definition is made of, outside node_modules. */
	files: string[];
}

/**
 * Evaluates the module at `apiPath`, which exports an Effect `HttpApi` as `api`, and
 * describes how to send a request to each of its endpoints. This runs in Node, so the
 * browser needs neither the definition nor Effect.
 */
export async function readEndpoints(
	projectDir: string,
	apiPath: string,
	{ withShapes }: { withShapes: boolean },
): Promise<EndpointManifest> {
	// Inside node_modules, the packages left out of the bundle resolve from the project.
	const outDir = join(projectDir, "node_modules/.neon-vite");
	const outfile = join(outDir, `api-${process.pid}-${Date.now()}.mjs`);
	await mkdir(outDir, { recursive: true });
	try {
		const { metafile } = await esbuild.build({
			absWorkingDir: projectDir,
			bundle: true,
			format: "esm",
			logLevel: "silent",
			metafile: true,
			outfile,
			packages: "external",
			platform: "node",
			stdin: {
				contents: describeApi(`./${relative(projectDir, apiPath)}`),
				resolveDir: projectDir,
			},
		});
		const module: { default: Record<string, Evaluated> } = await import(
			pathToFileURL(outfile).href
		);
		const describe = ({ readAst, ...endpoint }: Evaluated): Endpoint =>
			readAst && withShapes && "payload" in endpoint && endpoint.payload
				? {
						...endpoint,
						payload: {
							...endpoint.payload,
							shapes: shapesOf(readAst()),
						},
					}
				: endpoint;
		return {
			endpoints: Object.fromEntries(
				Object.entries(module.default).map(([name, endpoint]) => [
					name,
					describe(endpoint),
				]),
			),
			files: Object.keys(metafile.inputs)
				.filter((path) => path !== "<stdin>")
				.map((path) => resolve(projectDir, path)),
		};
	} finally {
		await rm(outfile, { force: true });
	}
}

/** `readAst` returns the schema of a payload in JSON. */
type Evaluated = Endpoint & { readAst?: () => Ast };

const describeApi = (apiPath: string) => `
import { Schema } from "effect";
import { HttpApi, HttpApiSchema } from "effect/http-api";
import * as definition from ${JSON.stringify(apiPath)};

const { api } = definition;
if (!HttpApi.isHttpApi(api)) {
	throw new Error(${JSON.stringify(`${apiPath} has to export an Effect HttpApi named "api"`)});
}
const endpoints = {};
HttpApi.reflect(api, {
	onGroup() {},
	onEndpoint({ endpoint, group, successes }) {
		const name = group.topLevel ? endpoint.identifier : group.identifier + "." + endpoint.identifier;
		endpoints[name] = describe(endpoint, [...successes.values()].flat());
	},
});
export default endpoints;

function describe({ method, path, payload }, successes) {
	if (successes.length === 0) return { path, unsupported: "streams its response" };
	for (const schema of successes) {
		if (HttpApiSchema.getResponseEncodingSchema(schema)._tag === "Uint8Array") {
			return { path, unsupported: "answers with bytes" };
		}
	}
	const [first] = payload.values();
	if (!first || method === "GET" || method === "HEAD" || method === "OPTIONS") return { method, path };
	const { _tag: encoding, contentType } = first.encoding;
	if (encoding === "Stream" || encoding === "Uint8Array") return { path, unsupported: "takes bytes or a stream" };
	const readAst = encoding === "Json"
		? () => Schema.toEncoded(Schema.toCodecJson(Schema.Union(first.schemas))).ast
		: undefined;
	return { method, path, readAst, payload: { contentType, encoding } };
}
`;
