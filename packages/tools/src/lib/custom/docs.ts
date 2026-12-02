import * as z from "zod";
import { NeonToolCallerError } from "../caller-error.js";
import {
	bindPublicTool,
	publishedId,
	type ToolClientOptions,
} from "../ergonomic/bind.js";
import type { NeonToolAnnotations, NeonToolCaller } from "../operation.js";

export const DEFAULT_SITE_SEARCH_URL =
	"https://br-frosty-cell-a5smzg39-assistant.compute.c-1.us-east-2.aws.neon.tech/site-search";
export const DEFAULT_DOCS_BASE_URL = "https://neon.com";

// A stalled upstream must not hold the caller for the host's whole tool timeout.
export const UPSTREAM_TIMEOUT_MS = 10_000;

export const upstreamSignal = (signal?: AbortSignal) => {
	const timeout = AbortSignal.timeout(UPSTREAM_TIMEOUT_MS);
	return signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
};

const docsAnnotations: NeonToolAnnotations = {
	readOnlyHint: true,
	destructiveHint: false,
	idempotentHint: true,
	openWorldHint: true,
};

const SITE_SEARCH_CATEGORIES = [
	"docs",
	"api",
	"postgresql",
	"guides",
	"faqs",
	"blog",
	"changelog",
] as const;

export const searchDocsInputSchema = z.strictObject({
	query: z
		.string()
		.trim()
		.min(1)
		.max(500)
		.describe(
			'What to search for, in words, e.g. "reset a branch" or "connection pooling".',
		),
	categories: z
		.array(z.enum(SITE_SEARCH_CATEGORIES))
		.min(1)
		.max(SITE_SEARCH_CATEGORIES.length)
		.refine((values) => new Set(values).size === values.length, {
			message: "categories must not repeat a value",
		})
		.optional()
		.describe(
			"Only these categories; api is the API reference, postgresql the PostgreSQL tutorial.",
		),
	limit: z
		.number()
		.int()
		.min(1)
		.max(40)
		.default(10)
		.describe("Maximum number of pages to return."),
});

export const getDocInputSchema = z.strictObject({
	slug: z
		.string()
		.max(500)
		.describe(
			"Slug, path, or URL of a {{docs.search}} hit, e.g. 'docs/guides/prisma'.",
		),
});

const UNEXPECTED_SEARCH_RESPONSE =
	"Neon site search returned an unexpected response";

// Unknown keys (score, collection) are stripped; they are not part of the tool result.
const searchDocsResponseSchema = z.object({
	hits: z.array(
		z.object({
			title: z.string(),
			url: z.string(),
			slug: z.string(),
			category: z.string(),
			breadcrumb: z.array(z.string()),
			heading: z.string(),
			excerpt: z.string(),
		}),
	),
});

const upstreamError = (body: unknown): string | undefined => {
	if (typeof body !== "object" || body === null || !("error" in body)) {
		return undefined;
	}
	return typeof body.error === "string" && body.error.trim() !== ""
		? body.error
		: undefined;
};

const PRINTABLE_ASCII = /^[\x20-\x7E]+$/;

const DEFAULT_CALLER_SOURCE = "neon_tools";

/**
 * The search service records each search by caller. A source that cannot be a
 * header falls back to the default; a user agent or client that cannot is dropped.
 */
export const searchDocsHeaders = (
	caller: NeonToolCaller | undefined,
): Record<string, string> => {
	const source = caller?.source.trim().slice(0, 100);
	const headers: Record<string, string> = {
		"Content-Type": "application/json",
		"x-caller-source":
			source && PRINTABLE_ASCII.test(source)
				? source
				: DEFAULT_CALLER_SOURCE,
	};
	const userAgent = caller?.userAgent?.trim().slice(0, 512);
	if (userAgent && PRINTABLE_ASCII.test(userAgent)) {
		headers["x-caller-user-agent"] = userAgent;
	}
	const client = caller?.client?.trim().slice(0, 100);
	if (client && client !== "unknown") {
		headers["x-caller-client"] = encodeURIComponent(client);
	}
	return headers;
};

const CONTROL_CHARACTER = /\p{Cc}/u;
// neon.tech redirects to the same path on neon.com.
const NEON_ORIGIN =
	/^(?:https?:\/\/)?(?:www\.)?neon\.(?:com|tech)(?::(?:80|443))?(?=[/?#]|$)/i;
const URL_SCHEME = /^[a-z][a-z0-9+.-]*:/i;
// Every page path in neon.com's sitemaps has this shape. neon.com answers paths with
// other characters (an encoded NUL or "..") with 400 or 403, which read as a server failure.
const SLUG = /^[\w-][\w.-]*(?:\/[\w-][\w.-]*)*$/;

// JSON.stringify leaves DEL, C1 controls, and bidi or line separators raw.
const quoteInput = (input: string) =>
	JSON.stringify(input.slice(0, 100)).replace(
		/[^\x20-\x7e]/g,
		(c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
	);

const ACCEPTED_FORMS =
	"Pass the slug of a docs search hit (docs/guides/prisma), its path (/docs/guides/prisma), or its URL (https://neon.com/docs/guides/prisma).";

const invalidDocSlug = (input: string, reason: string) =>
	new NeonToolCallerError(
		`Invalid doc slug ${quoteInput(input)}: ${reason}. ${ACCEPTED_FORMS}`,
	);

const parseDocSlug = (input: string, baseUrl: string): string => {
	let path = input.trim();
	if (CONTROL_CHARACTER.test(path)) {
		throw invalidDocSlug(input, "control characters are not allowed");
	}
	if (NEON_ORIGIN.test(path)) {
		path = path.replace(NEON_ORIGIN, "");
	} else if (path.startsWith(`${baseUrl}/`)) {
		path = path.slice(baseUrl.length);
	} else if (URL_SCHEME.test(path)) {
		throw invalidDocSlug(
			input,
			baseUrl === DEFAULT_DOCS_BASE_URL
				? "only neon.com and neon.tech URLs are accepted"
				: `only neon.com, neon.tech, and ${baseUrl} URLs are accepted`,
		);
	}
	path = path
		.replace(/[?#].*$/s, "")
		.replace(/^\//, "")
		.replace(/\/$/, "")
		.replace(/\.md$/, "");
	if (path === "") {
		throw invalidDocSlug(input, "it names no page");
	}
	if (!SLUG.test(path)) {
		throw invalidDocSlug(
			input,
			'a slug is letters, digits, ".", "_", and "-" separated by "/"',
		);
	}
	return path;
};

const searchDocsOutputSchema = z.looseObject({
	hits: z
		.array(
			z.looseObject({
				title: z.string(),
				url: z.string(),
				slug: z.string(),
				category: z.string(),
				breadcrumb: z.array(z.string()),
				heading: z.string(),
				excerpt: z.string(),
			}),
		)
		.describe("Matching doc sections."),
});

export const searchDocsTool = (options: ToolClientOptions) => {
	const url = options.siteSearchUrl ?? DEFAULT_SITE_SEARCH_URL;
	const fetchImpl = options.fetch ?? fetch;
	return bindPublicTool(
		{
			operationId: "docs.search",
			id: publishedId("docs.search"),
			title: "Search Documentation",
			description:
				"Searches neon.com docs, API reference, PostgreSQL tutorial, guides, FAQs, changelog, and blog for ranked pages with the slug {{docs.get}} reads.",
			inputSchema: searchDocsInputSchema,
			outputSchema: searchDocsOutputSchema,
			annotations: docsAnnotations,
			requiresApproval: false,
			metadata: {
				method: "POST",
				readOnlySafe: true,
				path: "/site-search",
				stability: "stable",
				deprecated: false,
				tags: ["Docs"],
			},
		},
		async (input, context) => {
			const response = await fetchImpl(url, {
				method: "POST",
				headers: searchDocsHeaders(context.caller),
				body: JSON.stringify(input),
				signal: upstreamSignal(context.signal),
			});
			const raw = await response.text();
			let body: unknown;
			try {
				body = JSON.parse(raw);
			} catch {
				throw new Error(
					`${UNEXPECTED_SEARCH_RESPONSE}: HTTP ${response.status}, body is not JSON`,
				);
			}
			if (response.status === 400) {
				throw new NeonToolCallerError(
					upstreamError(body) ??
						"Neon site search rejected the request",
				);
			}
			if (!response.ok) {
				throw new Error(
					`Neon site search failed: HTTP ${response.status}`,
				);
			}
			const parsed = searchDocsResponseSchema.safeParse(body);
			if (!parsed.success) {
				const issue = parsed.error.issues[0];
				throw new Error(
					`${UNEXPECTED_SEARCH_RESPONSE}: ${issue?.path.join(".")} ${issue?.message}`,
				);
			}
			return parsed.data;
		},
	);
};

// neon.com adds these notes to its generated .md pages for agents that browse the site.
// In a tool result they read as instructions injected into the page, and the footer bypasses
// feedback.send, which runs only when the user asks.
const AGENT_SKILLS_NOTE =
	/^(> Full Neon documentation index: [^\n]*\n)>\n> Agent skills: [^\n]*\n/m;
const FEEDBACK_NOTE = /\n---\n\nNote for AI assistants [^\n]*\s*$/;

const stripAgentNotes = (markdown: string) =>
	markdown.replace(AGENT_SKILLS_NOTE, "$1").replace(FEEDBACK_NOTE, "");

const getDocOutputSchema = z.looseObject({
	url: z.string(),
	markdown: z.string().describe("The page as markdown."),
});

export const getDocTool = (options: ToolClientOptions) => {
	const baseUrl = options.docsBaseUrl ?? DEFAULT_DOCS_BASE_URL;
	const fetchImpl = options.fetch ?? fetch;
	return bindPublicTool(
		{
			operationId: "docs.get",
			id: publishedId("docs.get"),
			title: "Get Documentation Page",
			description:
				"Returns one neon.com page as markdown, by the slug of a {{docs.search}} hit.",
			inputSchema: getDocInputSchema,
			outputSchema: getDocOutputSchema,
			annotations: docsAnnotations,
			requiresApproval: false,
			metadata: {
				method: "GET",
				readOnlySafe: true,
				path: "/{slug}.md",
				stability: "stable",
				deprecated: false,
				tags: ["Docs"],
			},
		},
		async (input, context) => {
			const mdSlug = `${parseDocSlug(input.slug, baseUrl)}.md`;
			const url = `${baseUrl}/${mdSlug}`;
			const response = await fetchImpl(url, {
				signal: upstreamSignal(context.signal),
			});
			if (response.status === 404) {
				throw new NeonToolCallerError(
					`Doc page not found: "${mdSlug}". Pass the slug of a docs search hit.`,
				);
			}
			// Vercel's firewall denies attack-shaped paths such as etc/passwd or wp-admin.
			if (
				response.status === 403 &&
				response.headers.get("x-vercel-mitigated") === "deny"
			) {
				throw new NeonToolCallerError(
					`neon.com's firewall refused "${mdSlug}", which is not a docs page. ${ACCEPTED_FORMS}`,
				);
			}
			if (!response.ok) {
				throw new Error(
					`Failed to fetch doc page "${mdSlug}": ${response.status} ${response.statusText}`,
				);
			}
			return { url, markdown: stripAgentNotes(await response.text()) };
		},
	);
};
