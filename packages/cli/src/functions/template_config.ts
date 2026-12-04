import { ConfigValidationError, defineConfig } from "@neon/config/v1";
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

export const templateConfigPath = (modulePath: string): string =>
	modulePath.replace(/\.ts$/, ".neon.ts");

export type TemplateBucket = {
	name: string;
	access?: "private" | "public_read";
};

export type TemplateTrigger = {
	name: string;
	functionPath?: string;
	enabled?: boolean;
} & (
	| { type: "schedule"; cron: string }
	| { type: "storage_object_created"; bucket: string; prefix?: string }
);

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
		if (text.length < 2 || text.at(-1) !== quote || /[\\"']/.test(inner)) {
			return refuse();
		}
		return inner;
	}
	if (quote !== "{" || !isCodeAt(kinds, start)) return refuse();
	const scan = scanObject(source, kinds, start);
	if (scan.close + 1 !== end) return refuse();
	const object: Record<string, unknown> = {};
	for (const entry of scan.entries) {
		if (!entry.keyed || entry.key === undefined || entry.key in object) {
			throw new TemplateConfigError(
				`line ${lineOf(source, entry.start)} is a spread, shorthand, method, or repeated property. Only \`key: value\` is read.`,
			);
		}
		object[entry.key] = readLiteral(
			source,
			kinds,
			entry.valueStart,
			entry.valueEnd,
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

const toggle = (value: unknown, key: string): boolean => {
	if (value === undefined || typeof value === "boolean")
		return value === true;
	throw new TemplateConfigError(
		`${key} must be true or false; a template only says which services it needs.`,
	);
};

const optionalString = (value: unknown): string | undefined =>
	typeof value === "string" ? value : undefined;

// `defineConfig` has already checked every trigger against the schema.
const readTrigger = (name: string, trigger: unknown): TemplateTrigger => {
	if (!isRecord(trigger)) {
		throw new TemplateConfigError(`triggers.${name} is not an object.`);
	}
	const functionPath = optionalString(trigger.functionPath);
	const shared = {
		name,
		...(functionPath !== undefined ? { functionPath } : {}),
		...(typeof trigger.enabled === "boolean"
			? { enabled: trigger.enabled }
			: {}),
	};
	if (trigger.type === "schedule" && typeof trigger.cron === "string") {
		return { ...shared, type: "schedule", cron: trigger.cron };
	}
	if (
		trigger.type === "storage_object_created" &&
		typeof trigger.bucket === "string"
	) {
		const prefix = optionalString(trigger.prefix);
		return {
			...shared,
			type: "storage_object_created",
			bucket: trigger.bucket,
			...(prefix !== undefined ? { prefix } : {}),
		};
	}
	throw new TemplateConfigError(`triggers.${name} has an unknown type.`);
};

/** Read and validate the text of a template's `neon.ts`. */
export const parseTemplateConfig = (source: string): TemplateConfig => {
	const config = readConfigObject(source);
	const unknown = Object.keys(config).filter(
		(key) => !DECLARABLE.includes(key),
	);
	if (unknown.length > 0) {
		throw new TemplateConfigError(
			`a template's neon.ts can declare ${DECLARABLE.join(", ")}, not ${unknown.join(", ")}.`,
		);
	}
	const preview = config.preview ?? {};
	if (
		!isRecord(preview) ||
		Object.keys(preview).some((key) => key !== "realtime")
	) {
		throw new TemplateConfigError("preview can only set realtime.");
	}
	try {
		defineConfig(config);
	} catch (error) {
		if (error instanceof ConfigValidationError) {
			throw new TemplateConfigError(error.message);
		}
		throw error;
	}
	if (
		!isRecord(config.functions) ||
		Object.keys(config.functions).length !== 1
	) {
		throw new TemplateConfigError(
			"functions must declare exactly one function: the one this file describes, which its triggers name.",
		);
	}
	const buckets = isRecord(config.buckets) ? config.buckets : {};
	const triggers = isRecord(config.triggers) ? config.triggers : {};
	return {
		auth: toggle(config.auth, "auth"),
		dataApi: toggle(config.dataApi, "dataApi"),
		aiGateway: toggle(config.aiGateway, "aiGateway"),
		realtime: toggle(preview.realtime, "preview.realtime"),
		buckets: Object.entries(buckets).map(([name, bucket]) => ({
			name,
			...(isRecord(bucket) &&
			(bucket.access === "private" || bucket.access === "public_read")
				? { access: bucket.access }
				: {}),
		})),
		triggers: Object.entries(triggers).map(([name, trigger]) =>
			readTrigger(name, trigger),
		),
	};
};
