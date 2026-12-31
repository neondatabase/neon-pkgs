import {
	type BucketObjectsListResponse,
	createNeonClient,
	type NeonClient,
	NeonClientError,
	type NeonConfig,
	type Paginated,
} from "@neon/sdk";
import * as z from "zod";
import { toolDescriptions } from "../../descriptions.gen.js";
import {
	type NeonOperationId,
	operationFactories,
} from "../../operations.gen.js";
import {
	missingBearerCredential,
	type NeonBearerCredential,
	requireBearerCredential,
} from "../auth.js";
import {
	type JsonSafe,
	type NeonSecretField,
	type NeonTool,
	type NeonToolAnnotations,
	type NeonToolExecutionContext,
	type NeonToolMetadataInput,
	toolMetadata,
} from "../operation.js";
import { toToolResult } from "../result.js";
import type { NeonToolId } from "./ids.js";

export interface ToolClientOptions {
	apiKey?: NeonBearerCredential;
	baseUrl?: string;
	fetch?: typeof fetch;
	wait?: NeonConfig["wait"];
	/** Where `docs.search` posts its query. */
	siteSearchUrl?: string;
	/** Where `docs.get` reads `<docsBaseUrl>/<slug>.md`. */
	docsBaseUrl?: string;
	/** The OpenAPI spec `api.search` reads. Defaults to the released Neon spec on neon.com. */
	apiSpecUrl?: string;
	/** Where `feedback.send` posts. */
	feedbackUrl?: string;
	/** The `source` `feedback.send` reports. */
	feedbackSource?: string;
}

const ALL_PAGES = " Returns every page. Pass limit to cap how many.";

const inertClient = createNeonClient({
	apiKey: "unused",
}).client;

type Snake<S extends string> = S extends `${infer Head}${infer Rest}`
	? Head extends Uppercase<Head>
		? Head extends Lowercase<Head>
			? `${Head}${Snake<Rest>}`
			: `_${Lowercase<Head>}${Snake<Rest>}`
		: `${Head}${Snake<Rest>}`
	: S;

type LastSegment<Id extends string> = Id extends `${string}.${infer Rest}`
	? LastSegment<Rest>
	: Id;

type ResourcePath<
	Id extends string,
	Acc extends string = "",
> = Id extends `${infer Head}.${infer Rest}`
	? ResourcePath<Rest, Acc extends "" ? Head : `${Acc}.${Head}`>
	: Acc;

type SnakeDots<Id extends string> = Id extends `${infer Head}.${infer Rest}`
	? `${Snake<Head>}_${SnakeDots<Rest>}`
	: Snake<Id>;

export type PublishedId<Id extends string> = Id extends `${string}.${string}`
	? `${Snake<LastSegment<Id>>}_${SnakeDots<ResourcePath<Id>>}`
	: Snake<Id>;

const snakeSegment = (segment: string) =>
	segment.replace(/[A-Z]/g, (character) => `_${character.toLowerCase()}`);

export const publishedId = <Id extends string>(id: Id): PublishedId<Id> => {
	const dot = id.lastIndexOf(".");
	if (dot === -1) {
		return snakeSegment(id) as PublishedId<Id>;
	}
	const verb = snakeSegment(id.slice(dot + 1));
	const resource = id.slice(0, dot).split(".").map(snakeSegment).join("_");
	return `${verb}_${resource}` as PublishedId<Id>;
};

const resolveApiKey = (
	options: ToolClientOptions,
	context?: NeonToolExecutionContext,
): NeonBearerCredential => {
	if (context !== undefined && "apiKey" in context) {
		if (context.apiKey === undefined) {
			throw new TypeError(
				"A Neon API key or OAuth access token is required",
			);
		}
		return requireBearerCredential(context.apiKey);
	}
	return options.apiKey === undefined
		? missingBearerCredential
		: requireBearerCredential(options.apiKey);
};

export const toolClient = (
	options: ToolClientOptions,
	context?: NeonToolExecutionContext,
): NeonClient<true> =>
	createNeonClient({
		apiKey: resolveApiKey(options, context),
		throwOnError: true,
		waitForReadiness: true,
		...(options.baseUrl === undefined ? {} : { baseUrl: options.baseUrl }),
		...(options.fetch === undefined ? {} : { fetch: options.fetch }),
		...(options.wait === undefined ? {} : { wait: options.wait }),
	});

const objectListPage = (
	value:
		| BucketObjectsListResponse
		| { error?: unknown; data?: BucketObjectsListResponse },
): BucketObjectsListResponse => {
	if ("objects" in value && "folders" in value) {
		return value;
	}
	if ("error" in value && value.error !== undefined) {
		throw value.error;
	}
	if ("data" in value && value.data !== undefined) {
		return value.data;
	}
	throw new NeonClientError("Object list returned no data.");
};

export const collectObjectList = async (
	neon: NeonClient<true>,
	input: {
		project_id: string;
		branch_id: string;
		bucket_name: string;
		prefix?: string;
		delimiter?: string;
		limit?: number;
	},
	signal?: AbortSignal,
) => {
	const folders: string[] = [];
	const objects: BucketObjectsListResponse["objects"] = [];
	let prefix = "";
	let cursor: string | undefined;
	for (;;) {
		const page = objectListPage(
			await neon.storage.objects.list(
				{
					projectId: input.project_id,
					branchId: input.branch_id,
					bucketName: input.bucket_name,
					...(input.prefix === undefined
						? {}
						: { prefix: input.prefix }),
					...(input.delimiter === undefined
						? {}
						: { delimiter: input.delimiter }),
					...(input.limit === undefined
						? {}
						: { limit: input.limit }),
					...(cursor === undefined ? {} : { cursor }),
				},
				{ signal },
			),
		);
		for (const folder of page.folders) {
			if (
				input.limit !== undefined &&
				folders.length + objects.length >= input.limit
			) {
				break;
			}
			folders.push(folder);
		}
		for (const object of page.objects) {
			if (
				input.limit !== undefined &&
				folders.length + objects.length >= input.limit
			) {
				break;
			}
			objects.push(object);
		}
		prefix = page.prefix;
		if (
			input.limit !== undefined &&
			folders.length + objects.length >= input.limit
		) {
			break;
		}
		if (page.next_cursor) {
			cursor = page.next_cursor;
			continue;
		}
		if (page.is_truncated) {
			throw new NeonClientError(
				"Object list was truncated without a next cursor.",
			);
		}
		break;
	}
	return { folders, objects, prefix };
};

export const collectPages = async <T>(
	list: Paginated<T, true>,
	maxItems?: number,
): Promise<T[]> => {
	if (maxItems === undefined) {
		return list.all();
	}

	const items: T[] = [];
	let cursor: string | undefined;
	for (;;) {
		const page = await list.page(cursor);
		items.push(...page.items);
		if (items.length >= maxItems) {
			return items.slice(0, maxItems);
		}
		if (!page.cursor || page.items.length === 0) {
			break;
		}
		cursor = page.cursor;
	}
	return items;
};

type ToolDefinition<
	InputSchema extends z.ZodType,
	Id extends string,
	Output,
	OutputSchema extends z.ZodType,
> = Omit<
	NeonTool<InputSchema, Id, JsonSafe<Awaited<Output>>, OutputSchema>,
	"execute" | "metadata"
> & { outputSchema: OutputSchema; metadata: NeonToolMetadataInput };

export const bindTool = <
	const InputSchema extends z.ZodType,
	const Id extends string,
	Output,
	OutputSchema extends z.ZodType,
>(
	options: ToolClientOptions,
	tool: ToolDefinition<InputSchema, Id, Output, OutputSchema>,
	run: (
		neon: NeonClient<true>,
		input: z.output<InputSchema>,
		signal: AbortSignal | undefined,
		context: NeonToolExecutionContext,
	) => Promise<Output>,
): NeonTool<InputSchema, Id, JsonSafe<Awaited<Output>>, OutputSchema> & {
	outputSchema: OutputSchema;
} => ({
	...tool,
	metadata: toolMetadata(tool.metadata),
	async execute(input, context) {
		const parsed = await tool.inputSchema.parseAsync(input);
		const result = await run(
			toolClient(options, context),
			parsed,
			context?.signal,
			context ?? {},
		);
		return toToolResult(result);
	},
});

/** A tool that calls no Neon API and so needs no credential. */
export const bindPublicTool = <
	const InputSchema extends z.ZodType,
	const Id extends string,
	Output,
	OutputSchema extends z.ZodType,
>(
	tool: ToolDefinition<InputSchema, Id, Output, OutputSchema>,
	run: (
		input: z.output<InputSchema>,
		context: NeonToolExecutionContext,
	) => Promise<Output>,
): NeonTool<InputSchema, Id, JsonSafe<Awaited<Output>>, OutputSchema> & {
	outputSchema: OutputSchema;
} => ({
	...tool,
	metadata: toolMetadata(tool.metadata),
	async execute(input, context) {
		const parsed = await tool.inputSchema.parseAsync(input);
		return toToolResult(await run(parsed, context ?? {}));
	},
});

type GeneratedTool<G extends NeonOperationId> = ReturnType<
	(typeof operationFactories)[G]
>;
type GeneratedSchema<G extends NeonOperationId> =
	GeneratedTool<G>["inputSchema"];
type GeneratedInput<G extends NeonOperationId> = z.output<GeneratedSchema<G>>;
type GeneratedArg<G extends NeonOperationId> = z.input<GeneratedSchema<G>>;

type FromGeneratedMeta = {
	list?: boolean;
	annotations?: NeonToolAnnotations;
	requiresApproval?: boolean;
	/** Defaults to a `GET` that needs no approval. */
	readOnlySafe?: boolean;
	secretOutputFields?: readonly NeonSecretField[];
	returnsOnlySecrets?: boolean;
};

type OmittedInput<G extends NeonOperationId, Keys extends string> = Omit<
	GeneratedInput<G>,
	Keys
>;
type OmittedArg<G extends NeonOperationId, Keys extends string> = Omit<
	GeneratedArg<G>,
	Keys
>;
type OmittedSchema<
	G extends NeonOperationId,
	Keys extends keyof GeneratedInput<G> & string,
> =
	GeneratedSchema<G> extends z.ZodObject<infer Shape, infer Config>
		? z.ZodObject<Omit<Shape, Keys>, Config>
		: z.ZodType<OmittedInput<G, Keys>, OmittedArg<G, Keys>>;

export function fromGenerated<
	const Id extends NeonToolId,
	const G extends NeonOperationId,
	Output,
	OutputSchema extends z.ZodType,
>(
	options: ToolClientOptions,
	spec: FromGeneratedMeta & {
		id: Id;
		generated: G;
		output: OutputSchema;
		run: (
			neon: NeonClient<true>,
			input: GeneratedInput<G>,
			signal?: AbortSignal,
		) => Promise<Output>;
	},
): NeonTool<
	GeneratedSchema<G>,
	PublishedId<Id>,
	JsonSafe<Awaited<Output>>,
	OutputSchema
> & { outputSchema: OutputSchema };
export function fromGenerated<
	const Id extends NeonToolId,
	const G extends NeonOperationId,
	const Keys extends keyof GeneratedInput<G> & string,
	Output,
	OutputSchema extends z.ZodType,
>(
	options: ToolClientOptions,
	spec: FromGeneratedMeta & {
		id: Id;
		generated: G;
		omit: readonly Keys[];
		output: OutputSchema;
		run: (
			neon: NeonClient<true>,
			input: OmittedInput<G, Keys>,
			signal?: AbortSignal,
		) => Promise<Output>;
	},
): NeonTool<
	OmittedSchema<G, Keys>,
	PublishedId<Id>,
	JsonSafe<Awaited<Output>>,
	OutputSchema
> & { outputSchema: OutputSchema };
export function fromGenerated(
	options: ToolClientOptions,
	spec: FromGeneratedMeta & {
		id: NeonToolId;
		generated: NeonOperationId;
		omit?: readonly string[];
		output: z.ZodType;
		run: (
			neon: NeonClient<true>,
			input: never,
			signal?: AbortSignal,
		) => Promise<unknown>;
	},
): NeonTool {
	const generated = operationFactories[spec.generated](inertClient);
	const schema = generated.inputSchema;
	const inputSchema =
		spec.omit === undefined || spec.omit.length === 0
			? schema
			: omitObjectKeys(schema, spec.omit);
	const description = toolDescriptions[spec.id] ?? generated.description;
	const requiresApproval =
		spec.requiresApproval ?? generated.requiresApproval;
	return {
		operationId: spec.id,
		id: publishedId(spec.id),
		title: generated.title,
		description: spec.list
			? `${description.trimEnd()}${ALL_PAGES}`
			: description,
		inputSchema,
		outputSchema: spec.output,
		annotations: spec.annotations ?? generated.annotations,
		requiresApproval,
		metadata: toolMetadata({
			...generated.metadata,
			readOnlySafe:
				spec.readOnlySafe ??
				(generated.metadata.method === "GET" && !requiresApproval),
			secretOutputFields: spec.secretOutputFields,
			returnsOnlySecrets: spec.returnsOnlySecrets,
		}),
		async execute(input, context) {
			const parsed = await inputSchema.parseAsync(input);
			const result = await spec.run(
				toolClient(options, context),
				parsed as never,
				context?.signal,
			);
			return toToolResult(result);
		},
	};
}

const omitObjectKeys = (
	schema: z.ZodType,
	keys: readonly string[],
): z.ZodType => {
	if (!(schema instanceof z.ZodObject)) {
		throw new TypeError("Generated tool input schemas must be objects");
	}
	const mask: Record<string, true> = {};
	for (const key of keys) {
		mask[key] = true;
	}
	return schema.omit(mask);
};
