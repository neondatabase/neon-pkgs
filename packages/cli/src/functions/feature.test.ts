import { expect, test } from "vitest";
import { parseFeature } from "./feature";

const FEATURE = {
	id: "photos",
	title: "Photos",
	description: "Photos.",
	plain: "uploads",
	dependencies: ["@scope/a@1.2.3", "b@1.0.0-rc.1"],
	buckets: ["photos"],
	files: ["server/photos.ts"],
	steps: [],
	scripts: [["db:generate", "--name", "photos"]],
};
const parse = (change: object) =>
	parseFeature(JSON.stringify({ ...FEATURE, ...change }), "photos");

test("reads a feature.json", () => {
	expect(parse({})).toEqual(FEATURE);
});

test("a field that this version doesn't know asks for an update", () => {
	expect(() => parse({ triggers: [] })).toThrow(
		'Template "photos" needs a newer version of the neon CLI. Update the CLI and retry.',
	);
});

test.each([
	[{ id: "other" }, "bad or mismatched id"],
	[{ files: undefined }, "a field is missing or malformed"],
	[{ files: ["../outside.ts"] }, "unsafe path ../outside.ts"],
	[{ files: ["/etc/hosts"] }, "unsafe path /etc/hosts"],
	[{ files: [".npmrc"] }, "unsafe path .npmrc"],
	[{ files: ["server/.env"] }, "unsafe path server/.env"],
	[{ files: ["bunfig.toml"] }, "unsafe path bunfig.toml"],
	[{ dependencies: ["a@^1.0.0"] }, "a@^1.0.0 is not an exact version"],
	[{ dependencies: ["--global"] }, "--global is not an exact version"],
	[{ scripts: [["setup", "&& rm"]] }, "characters that a shell reads"],
])("refuses %j", (change, why) => {
	expect(() => parse(change)).toThrow(why);
});
