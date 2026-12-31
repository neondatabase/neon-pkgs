import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { build } from "vite";
import { expect, test } from "vitest";
import { copyFixture, startApp, viteConfig } from "./app";

const definition = `import { Schema } from "effect";
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from "effect/http-api";

interface Folder {
	readonly name: string;
	readonly folders: readonly Folder[];
}
const Folder = Schema.Struct({
	name: Schema.String,
	folders: Schema.Array(Schema.suspend((): Schema.Codec<Folder> => Folder)),
}).annotate({ identifier: "Folder" });

export const api = HttpApi.make("app").add(
	HttpApiGroup.make("rows").add(
		HttpApiEndpoint.patch("update", "/rows", {
			payload: Schema.Array(
				Schema.Struct({
					id: Schema.String,
					changes: Schema.Struct({
						title: Schema.optionalKey(Schema.String),
						due: Schema.optional(Schema.Date),
					}).check(Schema.isMinProperties(1)),
				}),
			),
			success: Schema.String,
		}),
		HttpApiEndpoint.post("create", "/rows", {
			payload: Schema.Struct({
				folder: Schema.optionalKey(Folder),
				labels: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
				anything: Schema.optionalKey(Schema.Unknown),
				rest: Schema.optionalKey(
					Schema.StructWithRest(Schema.Struct({ a: Schema.String }), [
						Schema.Record(Schema.String, Schema.String),
					]),
				),
				shape: Schema.optionalKey(
					Schema.Union([
						Schema.Struct({ kind: Schema.Literal("circle"), radius: Schema.Number }),
						Schema.Struct({ kind: Schema.Literal("square"), side: Schema.Number }),
					]),
				),
				pair: Schema.optionalKey(
					Schema.Tuple([Schema.String, Schema.Struct({ b: Schema.String })]),
				),
			}),
			success: Schema.String,
		}),
	),
);
`;

/** Answers with the payload that it got. */
const echo = `export default async (request: Request) => Response.json(await request.text());`;

async function rowsApp() {
	const root = await copyFixture();
	await writeFile(join(root, "shared/api.ts"), definition);
	await writeFile(join(root, "functions/api.ts"), echo);
	return root;
}

test("in development, call refuses a field that the endpoint does not take, and names it", async () => {
	const { client } = await startApp(await rowsApp());
	/** The page was not type checked, or its value is `any`. */
	const call = (name: string, input: object): Promise<unknown> =>
		Reflect.apply(client.call, undefined, [name, input]);
	const refused = (name: string, payload: unknown) =>
		call(`rows.${name}`, { payload }).then(
			() => "sent",
			(error: Error) => `${error.name}: ${error.message}`,
		);

	const row = { id: "a", changes: { title: "b" } };
	expect(await refused("update", [row, { ...row, priority: 1 }])).toBe(
		'TypeError: call: rows.update does not take "priority", at payload[1].priority. Add it to the payload of the endpoint, or leave it out.',
	);
	expect(
		await refused("update", [{ ...row, changes: { priority: 1 } }]),
	).toContain("at payload[0].changes.priority.");
	const folder = { name: "a", folders: [{ name: "b", folders: [], c: 1 }] };
	expect(await refused("create", { folder })).toContain(
		"at payload.folder.folders[0].c.",
	);
	expect(
		await refused("create", { shape: { kind: "circle", color: 1 } }),
	).toContain("at payload.shape.color.");
	expect(await refused("create", { pair: ["a", { c: 1 }] })).toContain(
		"at payload.pair[1].c.",
	);

	for (const [name, payload] of [
		["update", [{ ...row, priority: undefined }]],
		["update", [{ ...row, changes: { due: new Date(0) } }]],
		["create", { labels: { any: "a" }, anything: { any: { any: 1 } } }],
		["create", { rest: { a: "a", any: "b" } }],
		["create", { shape: { kind: "square", side: 1 } }],
		// The API says what is wrong with a value of another type.
		["create", { shape: "a", folder: null, pair: [1, 2, { c: 3 }] }],
	]) {
		expect(await refused(String(name), payload)).toBe("sent");
	}
});

test("a build sends the field, and holds nothing of the payload", async () => {
	const root = await rowsApp();
	await build(viteConfig(root));
	const assets = join(root, "dist/assets");
	const scripts = (await readdir(assets)).filter((name) =>
		name.endsWith(".js"),
	);
	for (const name of scripts) {
		const script = await readFile(join(assets, name), "utf8");
		expect(script).not.toMatch(/changes|folders|does not take/);
	}
});
