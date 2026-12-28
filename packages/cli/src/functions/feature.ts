import { isContainedRelativePath } from "./registry.js";

/**
 * A feature is a template with files for several places of a `@neon/vite` project. Its
 * `feature.json` says what to copy and install, and what is left for the user to edit.
 */
export type Feature = {
	id: string;
	title: string;
	description: string;
	/** The template for a project without `@neon/vite`. */
	plain: string;
	/** Exact `name@version` pins. */
	dependencies: string[];
	/** Private buckets, which are declared in neon.ts. */
	buckets: string[];
	/** Paths next to `feature.json`, and the same paths in the project. */
	files: string[];
	/** Edits to the user's own files, one line each. */
	steps: string[];
	/** package.json scripts to run after the edits, each with its arguments. */
	scripts: string[][];
};

const TEXTS = ["id", "title", "description", "plain"] as const;
const LISTS = ["dependencies", "buckets", "files", "steps"] as const;
const KEYS = new Set<string>([...TEXTS, ...LISTS, "scripts"]);

// The same pin as in template.schema.json. It becomes an argument of the package manager.
const PINNED_PACKAGE =
	/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*@\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const SCRIPT_WORD = /^[A-Za-z0-9:_-]+$/;

const isText = (value: unknown): value is string =>
	typeof value === "string" && value !== "";
const isTexts = (value: unknown): value is string[] =>
	Array.isArray(value) && value.every(isText);

const isFeature = (data: object): data is Feature => {
	const values = new Map<string, unknown>(Object.entries(data));
	const scripts = values.get("scripts");
	return (
		TEXTS.every((key) => isText(values.get(key))) &&
		LISTS.every((key) => isTexts(values.get(key))) &&
		Array.isArray(scripts) &&
		scripts.every((script) => isTexts(script) && script.length > 0)
	);
};

export const parseFeature = (text: string, id: string): Feature => {
	const data: unknown = JSON.parse(text);
	const invalid = (why: string) =>
		new Error(`Invalid feature.json for "${id}": ${why}.`);
	if (typeof data !== "object" || data === null) {
		throw invalid("it is not an object");
	}
	// Something that this version would leave out without a word.
	if (Object.keys(data).some((key) => !KEYS.has(key))) {
		throw new Error(
			`Template "${id}" needs a newer version of the neon CLI. Update the CLI and retry.`,
		);
	}
	if (!isFeature(data)) throw invalid("a field is missing or malformed");
	if (data.id !== id) throw invalid("bad or mismatched id");
	// Only source files. One such as .npmrc would change how the packages are installed.
	const path = data.files.find(
		(file) =>
			!isContainedRelativePath(file) ||
			!file.includes("/") ||
			file.split("/").some((part) => part.startsWith(".")),
	);
	if (path !== undefined) throw invalid(`unsafe path ${path}`);
	const pin = data.dependencies.find((name) => !PINNED_PACKAGE.test(name));
	if (pin !== undefined) throw invalid(`${pin} is not an exact version`);
	if (data.scripts.flat().some((word) => !SCRIPT_WORD.test(word))) {
		throw invalid("a script has characters that a shell reads");
	}
	return data;
};
