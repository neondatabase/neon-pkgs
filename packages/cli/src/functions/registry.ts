import { didYouMean, REDACTED_INVALID_VALUE } from "../errors.js";
import {
	parseTemplateAgentTooling,
	type TemplateAgentTooling,
	TemplateToolingError,
} from "../templates/agent_tooling.js";
import { entrypointProblem } from "./entrypoint.js";

const MAX_PATH_LENGTH = 255;
export const MAX_FILE_BYTES = 256 * 1024;
export const MAX_TOTAL_BYTES = 2 * 1024 * 1024;
export const MAX_JSON_BYTES = 1 * 1024 * 1024;

const WINDOWS_ABSOLUTE = /^[A-Za-z]:/;

export const isContainedRelativePath = (value: string): boolean =>
	value !== "" &&
	value.length <= MAX_PATH_LENGTH &&
	!value.includes("\0") &&
	!value.includes("\\") &&
	!value.startsWith("/") &&
	!WINDOWS_ABSOLUTE.test(value) &&
	!value
		.split("/")
		.some((part) => part === "" || part === "." || part === "..");

export type FunctionTemplateEnvironment = {
	name: string;
	description: string;
	/** Written as the declaration's `required`. Defaults to `true`. */
	required?: boolean | "default-branch";
};

export type TemplateLayout = "router" | "separate";

export type FunctionTemplateOperation = {
	id: string;
	title: string;
	description: string;
	source: string;
	route?: string;
	slug?: string;
	recommended: boolean;
};

export type FunctionTemplate = {
	id: string;
	provider?: string;
	title: string;
	description: string;
	layout: TemplateLayout;
	dependencies: string[];
	environment: FunctionTemplateEnvironment[];
	operations?: FunctionTemplateOperation[];
	/**
	 * A Python template: a uv project copied as it is, file by file from `functions/`, and
	 * declared with `runtime: "python314"` and this `entrypoint`.
	 */
	python?: { entrypoint: string; files: string[] };
	/** Skills, MCP servers, and CLIs the template suggests for coding agents. */
	agent?: TemplateAgentTooling;
};

export const GITHUB_OWNER_PATTERN =
	"^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?$";
export const GITHUB_REPO_PATTERN = "^(?!\\.\\.?$)[A-Za-z0-9._-]{1,100}$";
export const GITHUB_REF_PATTERN = "^[A-Za-z0-9._/+-]{1,255}$";
export const DEFAULT_GITHUB_REF = "HEAD";

export const remoteSourceJsonSchema = {
	type: "object",
	minProperties: 1,
} as const;

export type GithubTemplateSource = {
	owner: string;
	repo: string;
	ref: string;
	dir?: string;
};

export type TemplateRemoteSource = {
	github: GithubTemplateSource;
};

export type RegistryIndexEntry = {
	id: string;
	provider?: string;
	title: string;
	description: string;
	path?: string;
	logo?: string;
	website?: string;
	source?: TemplateRemoteSource;
	unsupportedSource?: true;
};

export const allowGithubTemplateSources = (schema: object): object => {
	const clone = structuredClone(schema) as {
		properties?: {
			templates?: { items?: { properties?: Record<string, unknown> } };
		};
	};
	const properties = clone.properties?.templates?.items?.properties;
	if (properties && properties.source === undefined) {
		properties.source = remoteSourceJsonSchema;
	}
	return clone;
};

/**
 * The published template schema predates `agent` and closes its properties, so the CLI
 * admits the field and validates it in {@link parseTemplateAgentTooling} instead.
 */
export const allowTemplateAgentTooling = (schema: object): object => {
	const clone = structuredClone(schema) as {
		properties?: Record<string, unknown>;
	};
	if (clone.properties && clone.properties.agent === undefined) {
		clone.properties.agent = { type: "object" };
	}
	return clone;
};

/**
 * The template.json fields a Python template uses, accepted before the published template
 * schema lists them, the way {@link allowGithubTemplateSources} accepts `source`.
 */
const PYTHON_TEMPLATE_PROPERTIES = {
	runtime: { enum: ["nodejs24", "python314"] },
	entrypoint: { type: "string" },
	files: { type: "array", items: { type: "string" }, minItems: 1 },
} as const;

export const allowPythonTemplates = (schema: object): object => {
	const clone = structuredClone(schema) as {
		properties?: Record<string, unknown>;
	};
	const properties = clone.properties;
	if (properties) {
		for (const [key, value] of Object.entries(PYTHON_TEMPLATE_PROPERTIES)) {
			if (properties[key] === undefined) properties[key] = value;
		}
	}
	return clone;
};

export type SchemaValidate<T> = {
	check(data: unknown): data is T;
	errorsText(): string;
};

export type RegistryIndexDocument = {
	templates: Array<
		Omit<RegistryIndexEntry, "path" | "source" | "unsupportedSource"> & {
			path: string;
			source?: unknown;
		}
	>;
};

export type TemplateDocument = Omit<
	FunctionTemplate,
	"dependencies" | "environment" | "python" | "agent"
> & {
	dependencies?: string[];
	environment?: FunctionTemplateEnvironment[];
	runtime?: "nodejs24" | "python314";
	entrypoint?: string;
	files?: string[];
	agent?: unknown;
};

function assertValid<T>(
	validate: SchemaValidate<T>,
	data: unknown,
	label: string,
): asserts data is T {
	if (!validate.check(data)) {
		throw new Error(`${label}: ${validate.errorsText()}`);
	}
}

export const recommendedOperations = (
	operations: readonly FunctionTemplateOperation[],
): FunctionTemplateOperation[] =>
	operations.filter((operation) => operation.recommended);

export const resolveOperationById = (
	operations: readonly FunctionTemplateOperation[],
	id: string,
): FunctionTemplateOperation => {
	const operation = operations.find((candidate) => candidate.id === id);
	if (!operation) {
		const ids = operations.map((candidate) => candidate.id);
		throw new Error(
			`Unknown operation ${REDACTED_INVALID_VALUE}.${didYouMean([id], ids)} Available operations: ${ids.join(", ")}.`,
		);
	}
	return operation;
};

export const parseRegistryIndex = (
	text: string,
	validate: SchemaValidate<RegistryIndexDocument>,
): RegistryIndexEntry[] => {
	const data: unknown = JSON.parse(text);
	assertValid(validate, data, "Invalid function registry");
	const seen = new Set<string>();
	return data.templates.map((item, index) => {
		const at = `templates[${index}] ("${item.id}")`;
		if (seen.has(item.id)) {
			throw new Error(`Invalid function registry: ${at} repeats an id.`);
		}
		if (!isContainedRelativePath(item.path)) {
			throw new Error(
				`Invalid function registry: ${at} has a missing or unsafe path.`,
			);
		}
		seen.add(item.id);
		const { source, ...entry } = item;
		if (source === undefined) return entry;
		if (!isRecord(source) || Object.keys(source).length === 0) {
			throw new Error(
				`Invalid function registry: ${at} has an invalid source.`,
			);
		}
		if (!isGithubSourceDocument(source)) {
			return { ...entry, unsupportedSource: true };
		}
		const invalid = invalidGithubField(source.github);
		if (invalid) {
			throw new Error(
				`Invalid function registry: ${at} has an invalid source.${invalid}.`,
			);
		}
		const github = source.github as GithubSourceDocument;
		return {
			...entry,
			source: {
				github: { ...github, ref: github.ref ?? DEFAULT_GITHUB_REF },
			},
		};
	});
};

type GithubSourceDocument = Omit<GithubTemplateSource, "ref"> & {
	ref?: string;
};

const GITHUB_SOURCE_KEYS = new Set(["owner", "repo", "ref", "dir"]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const isGithubSourceDocument = (
	source: Record<string, unknown>,
): source is { github: Record<string, unknown> } =>
	Object.keys(source).join() === "github" &&
	(!isRecord(source.github) ||
		Object.keys(source.github).every((key) => GITHUB_SOURCE_KEYS.has(key)));

const matches = (pattern: string, value: unknown) =>
	typeof value === "string" && new RegExp(pattern).test(value);

const optionalPath = (value: unknown, pattern?: string) =>
	value === undefined ||
	(typeof value === "string" &&
		(pattern === undefined || matches(pattern, value)) &&
		isContainedRelativePath(value));

const invalidGithubField = (github: unknown): string | undefined => {
	if (!isRecord(github)) return "github";
	if (!matches(GITHUB_OWNER_PATTERN, github.owner)) return "github.owner";
	if (!matches(GITHUB_REPO_PATTERN, github.repo)) return "github.repo";
	if (!optionalPath(github.ref, GITHUB_REF_PATTERN)) return "github.ref";
	if (!optionalPath(github.dir)) return "github.dir";
	return undefined;
};

/** A python314 template: its project files, copied as they are, and its app. */
const pythonTemplate = (
	data: TemplateDocument,
	agent: TemplateAgentTooling | undefined,
): FunctionTemplate => {
	const invalid = (why: string) =>
		new Error(`Invalid template.json for "${data.id}": ${why}`);
	const problem =
		data.entrypoint === undefined
			? "is required"
			: entrypointProblem(data.entrypoint);
	if (problem !== undefined || data.entrypoint === undefined) {
		throw invalid(`a python314 template's entrypoint ${problem}.`);
	}
	const files = data.files ?? [];
	if (!files.includes("pyproject.toml")) {
		throw invalid(
			"a python314 template's files must include pyproject.toml.",
		);
	}
	if (files.some((file) => !isContainedRelativePath(file))) {
		throw invalid("files must be relative paths inside functions/.");
	}
	if (
		(data.operations?.length ?? 0) > 0 ||
		(data.dependencies?.length ?? 0) > 0
	) {
		throw invalid(
			"a python314 template has no operations or npm dependencies; its dependencies go in its pyproject.toml.",
		);
	}
	return {
		id: data.id,
		...(data.provider ? { provider: data.provider } : {}),
		title: data.title,
		description: data.description,
		layout: data.layout,
		dependencies: [],
		environment: data.environment ?? [],
		python: { entrypoint: data.entrypoint, files: [...new Set(files)] },
		...(agent ? { agent } : {}),
	};
};

export const parseTemplateItem = (
	text: string,
	validate: SchemaValidate<TemplateDocument>,
	expectedId?: string,
): FunctionTemplate => {
	const data: unknown = JSON.parse(text);
	assertValid(validate, data, "Invalid template.json");
	if (expectedId !== undefined && data.id !== expectedId) {
		throw new Error("Invalid template.json: bad or mismatched id.");
	}
	let agent: TemplateAgentTooling | undefined;
	if (data.agent !== undefined) {
		try {
			agent = parseTemplateAgentTooling(data.agent);
		} catch (error) {
			if (!(error instanceof TemplateToolingError)) throw error;
			throw new Error(
				`Invalid template.json for "${data.id}": ${error.message}`,
			);
		}
	}
	if (data.runtime === "python314") return pythonTemplate(data, agent);
	if (data.entrypoint !== undefined || data.files !== undefined) {
		throw new Error(
			`Invalid template.json for "${data.id}": entrypoint and files are for python314 templates.`,
		);
	}
	const operations = data.operations?.map((operation) => {
		if (!isContainedRelativePath(operation.source)) {
			throw new Error(
				`Invalid template.json for "${data.id}": malformed operations.`,
			);
		}
		return data.layout === "separate"
			? operation
			: { ...operation, route: operation.route ?? `/${operation.id}` };
	});
	return {
		id: data.id,
		...(data.provider ? { provider: data.provider } : {}),
		title: data.title,
		description: data.description,
		layout: data.layout,
		dependencies: data.dependencies ?? [],
		environment: data.environment ?? [],
		...(operations ? { operations } : {}),
		...(agent ? { agent } : {}),
	};
};
