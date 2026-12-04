import {
	type BucketDef,
	ConfigValidationError,
	defineConfig,
	type FunctionTriggerDef,
} from "@neon/config/v1";
import {
	classify,
	findConfigObject,
	isCodeAt,
	type SourceKinds,
	SourceScanError,
	scanObject,
} from "../config_source.js";

/**
 * The `neon.ts` a template ships next to a function module, read as data. Templates can come
 * from any GitHub repository, so the file is scanned for literal values and never run.
 */

/** Where a module's `neon.ts` would be. Only a `.ts` module can ship one. */
export const templateConfigPath = (modulePath: string): string | undefined =>
	modulePath.endsWith(".ts")
		? `${modulePath.slice(0, -".ts".length)}.neon.ts`
		: undefined;

export type TemplateBucket = BucketDef & { name: string };

/** A trigger as the template declares it. `function` is rebound to the scaffolded slug. */
export type TemplateTrigger = FunctionTriggerDef & { name: string };

/** What one function needs on its branch. */
export type TemplateConfig = {
	auth: boolean;
	dataApi: boolean;
	aiGateway: boolean;
	realtime: boolean;
	buckets: TemplateBucket[];
	triggers: TemplateTrigger[];
};

export class TemplateConfigError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "TemplateConfigError";
	}
}

const DECLARABLE = [
	"auth",
	"dataApi",
	"aiGateway",
	"functions",
	"buckets",
	"triggers",
	"preview",
];

// Deep enough for any neon.ts; the reader recurses once per level.
const MAX_DEPTH = 16;

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const lineOf = (source: string, index: number): number =>
	source.slice(0, index).split("\n").length;

/** The value between `start` and `end`: an object literal, a string, a number, or a boolean. */
const readLiteral = (
	source: string,
	kinds: SourceKinds,
	start: number,
	end: number,
	depth = 0,
): unknown => {
	const text = source.slice(start, end);
	const refuse = (): never => {
		throw new TemplateConfigError(
			`line ${lineOf(source, start)} sets \`${text.split("\n")[0]}\`. Only literal values are read: objects, strings, numbers, true, and false.`,
		);
	};
	if (text === "true") return true;
	if (text === "false") return false;
	if (/^-?\d+(?:\.\d+)?$/.test(text)) return Number(text);
	const quote = text[0];
	if (quote === '"' || quote === "'") {
		const inner = text.slice(1, -1);
		if (
			text.length < 2 ||
			text.at(-1) !== quote ||
			inner.includes(quote) ||
			inner.includes("\\")
		) {
			return refuse();
		}
		return inner;
	}
	if (quote !== "{" || !isCodeAt(kinds, start)) return refuse();
	if (depth === MAX_DEPTH) {
		throw new TemplateConfigError(
			`line ${lineOf(source, start)} nests objects more than ${MAX_DEPTH} deep.`,
		);
	}
	const scan = scanObject(source, kinds, start);
	if (scan.close + 1 !== end) return refuse();
	const object: Record<string, unknown> = {};
	const seen = new Set<string>();
	for (const entry of scan.entries) {
		if (!entry.keyed || entry.key === undefined || seen.has(entry.key)) {
			throw new TemplateConfigError(
				`line ${lineOf(source, entry.start)} is a spread, shorthand, method, or repeated property. Only \`key: value\` is read.`,
			);
		}
		// Assigning it, here or in the neon.ts it is copied into, sets a prototype.
		if (entry.key === "__proto__") {
			throw new TemplateConfigError(
				`line ${lineOf(source, entry.start)} uses the key __proto__.`,
			);
		}
		seen.add(entry.key);
		object[entry.key] = readLiteral(
			source,
			kinds,
			entry.valueStart,
			entry.valueEnd,
			depth + 1,
		);
	}
	return object;
};

const readConfigObject = (source: string): Record<string, unknown> => {
	try {
		const kinds = classify(source);
		const open = findConfigObject(source, kinds);
		const { close } = scanObject(source, kinds, open);
		const config = readLiteral(source, kinds, open, close + 1);
		if (isRecord(config)) return config;
	} catch (error) {
		if (error instanceof SourceScanError) {
			throw new TemplateConfigError(`${error.message}.`);
		}
		throw error;
	}
	throw new TemplateConfigError("no defineConfig({ … }) object.");
};

// The schema also accepts object forms; a template only says whether it needs the service.
const toggle = (value: unknown, key: string): boolean => {
	if (value === undefined || typeof value === "boolean")
		return value === true;
	throw new TemplateConfigError(`${key} must be true or false.`);
};

/** Read and validate the text of a template's `neon.ts`. */
export const parseTemplateConfig = (source: string): TemplateConfig => {
	const input = readConfigObject(source);
	const unknown = Object.keys(input).filter(
		(key) => !DECLARABLE.includes(key),
	);
	if (unknown.length > 0) {
		throw new TemplateConfigError(
			`a template's neon.ts can declare ${DECLARABLE.join(", ")}, not ${unknown.join(", ")}.`,
		);
	}
	const preview = input.preview ?? {};
	if (
		!isRecord(preview) ||
		Object.keys(preview).some((key) => key !== "realtime")
	) {
		throw new TemplateConfigError("preview can only set realtime.");
	}
	let config: ReturnType<typeof defineConfig>;
	try {
		config = defineConfig(input);
	} catch (error) {
		if (error instanceof ConfigValidationError) {
			throw new TemplateConfigError(error.message);
		}
		throw error;
	}
	if (Object.keys(config.functions ?? {}).length !== 1) {
		throw new TemplateConfigError(
			"functions must declare exactly one function: the one this file describes, which its triggers name.",
		);
	}
	return {
		auth: toggle(input.auth, "auth"),
		dataApi: toggle(input.dataApi, "dataApi"),
		aiGateway: toggle(input.aiGateway, "aiGateway"),
		realtime: toggle(preview.realtime, "preview.realtime"),
		buckets: Object.entries(config.buckets ?? {}).map(([name, bucket]) => ({
			name,
			...bucket,
		})),
		triggers: Object.entries(config.triggers ?? {}).map(
			([name, trigger]) => ({ name, ...trigger }),
		),
	};
};
