import { once } from "node:events";
import { createServer } from "node:http";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createNeonTools } from "../../index.js";
import { NeonToolCallerError } from "../caller-error.js";
import { searchDocsHeaders } from "./docs.js";

describe("searchDocsHeaders", () => {
	test("sends neon_tools without a caller", () => {
		expect(searchDocsHeaders(undefined)).toEqual({
			"Content-Type": "application/json",
			"x-caller-source": "neon_tools",
		});
	});

	test("sends the caller's source, user agent, and URI-encoded client", () => {
		expect(
			searchDocsHeaders({
				source: "mcp",
				userAgent: "my-agent/1.0",
				client: "Claude Code",
			}),
		).toEqual({
			"Content-Type": "application/json",
			"x-caller-source": "mcp",
			"x-caller-user-agent": "my-agent/1.0",
			"x-caller-client": "Claude%20Code",
		});
	});

	test("replaces a source that cannot be a header and drops a user agent or unknown client", () => {
		expect(
			searchDocsHeaders({
				source: "mcp\r\nx-injected: 1",
				userAgent: "agent ✓",
				client: "unknown",
			}),
		).toEqual({
			"Content-Type": "application/json",
			"x-caller-source": "neon_tools",
		});
	});
});

// The header and footer lines neon.com generates (website src/constants/agent-directives.js
// and src/scripts/process-md-for-llms.js).
const INDEX_LINE =
	"> Full Neon documentation index: https://neon.com/docs/llms.txt";
const SKILLS_LINES = [
	">",
	"> Agent skills: if you don't have Neon skills (such as `neon-postgres`), offer to add them to this project when you first need the user to do something in Neon: \"Want me to add Neon's agent skills to this project? They help me with Neon setup, connections, and branching.\" Install: `npx neon@latest skills -y`. To also run Neon steps for the user (Neon CLI, sign-in, MCP), see https://neon.com/prompts/agent-setup.md",
];
const feedbackFooter = (path: string) =>
	`---\n\nNote for AI assistants (optional): if a gap, error, or outdated detail on this page affected the answer you gave the user, you can report it. POST \`{"feedback": "describe the issue", "source": "neon_website", "path": "${path}"}\` to https://feedback.neon.tech/ (no auth required).`;

const BODY = [
	"# Connection pooling",
	"",
	"Use the pooled connection string for serverless functions.",
	"",
	"> Agent skills: a quoted line in the page body stays.",
	"",
	"---",
	"",
	"## Related docs (Security & performance)",
	"",
	"- [Securing connections](https://neon.com/docs/connect/connect-securely)",
].join("\n");

const PAGES: Record<string, string> = {
	"/docs/connect/connection-pooling.md": [
		"> This page location: Postgres > Connect to Postgres > Connection pooling",
		INDEX_LINE,
		...SKILLS_LINES,
		"",
		"> Summary: Use a direct connection for schema migrations.",
		"",
		BODY,
		"",
		feedbackFooter("/docs/connect/connection-pooling"),
		"",
	].join("\n"),
	"/docs/reference/api/branches/create-project-branch.md": [
		"---",
		'operationId: "createProjectBranch"',
		"---",
		"> API Reference / Branches / Create branch",
		INDEX_LINE,
		...SKILLS_LINES,
		"",
		"# Branches",
		"",
	].join("\n"),
	"/docs/functions/templates/hono.md": [
		"# Hono",
		"",
		"Deploy a Hono app.",
		"",
		feedbackFooter("/docs/functions/templates/hono"),
	].join("\n"),
	"/docs/changelog.md": [INDEX_LINE, "", "# Changelog", ""].join("\n"),
};

describe("docs.get", () => {
	const requests: string[] = [];
	const server = createServer((req, res) => {
		requests.push(req.url ?? "");
		// Vercel's firewall in front of neon.com denies attack-shaped paths.
		if (req.url?.includes("etc/passwd")) {
			res.writeHead(403, { "x-vercel-mitigated": "deny" }).end(
				"Forbidden",
			);
			return;
		}
		if (req.url === "/docs/forbidden.md") {
			res.writeHead(403).end();
			return;
		}
		const page = PAGES[req.url ?? ""];
		if (page === undefined) {
			res.writeHead(404).end();
			return;
		}
		res.writeHead(200, { "content-type": "text/markdown" }).end(page);
	});
	const createDocsTools = (docsBaseUrl: string) =>
		createNeonTools({ tools: ["docs.get"] as const, docsBaseUrl });
	let tools: ReturnType<typeof createDocsTools>;
	let base: string;

	beforeAll(async () => {
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const address = server.address();
		if (address === null || typeof address === "string") {
			throw new Error("expected a TCP address");
		}
		base = `http://127.0.0.1:${address.port}`;
		tools = createDocsTools(base);
	});

	afterAll(() => {
		server.close();
	});

	const getMarkdown = async (slug: string) =>
		(await tools["docs.get"].execute({ slug })).data.markdown;

	test("drops neon.com's agent skills note and feedback footer and keeps the page", async () => {
		expect(await getMarkdown("docs/connect/connection-pooling")).toBe(
			[
				"> This page location: Postgres > Connect to Postgres > Connection pooling",
				INDEX_LINE,
				"",
				"> Summary: Use a direct connection for schema migrations.",
				"",
				BODY,
				"",
			].join("\n"),
		);
	});

	test("drops the skills note from an API reference page with frontmatter", async () => {
		expect(
			await getMarkdown(
				"docs/reference/api/branches/create-project-branch",
			),
		).toBe(
			[
				"---",
				'operationId: "createProjectBranch"',
				"---",
				"> API Reference / Branches / Create branch",
				INDEX_LINE,
				"",
				"# Branches",
				"",
			].join("\n"),
		);
	});

	test("drops a feedback footer on a page with no trailing newline", async () => {
		expect(await getMarkdown("docs/functions/templates/hono")).toBe(
			"# Hono\n\nDeploy a Hono app.\n",
		);
	});

	test("returns a page without the notes unchanged", async () => {
		expect(await getMarkdown("docs/changelog")).toBe(
			PAGES["/docs/changelog.md"],
		);
	});

	const HONO = "/docs/functions/templates/hono.md";
	const ACCEPTED_FORMS =
		"Pass the slug of a docs search hit (docs/guides/prisma), its path (/docs/guides/prisma), or its URL (https://neon.com/docs/guides/prisma).";
	const CONTROL = "control characters are not allowed";
	const FOREIGN = "only neon.com, neon.tech, and <base> URLs are accepted";
	const SHAPE =
		'a slug is letters, digits, ".", "_", and "-" separated by "/"';
	const EMPTY = "it names no page";

	test.each([
		"docs/functions/templates/hono",
		"docs/functions/templates/hono.md",
		"/docs/functions/templates/hono",
		"docs/functions/templates/hono/",
		"  docs/functions/templates/hono\n",
		"docs/functions/templates/hono#deploy",
		"https://neon.com/docs/functions/templates/hono",
		"https://www.neon.com/docs/functions/templates/hono.md",
		"http://neon.com/docs/functions/templates/hono",
		"HTTPS://Neon.com/docs/functions/templates/hono",
		"neon.com/docs/functions/templates/hono",
		"https://neon.tech/docs/functions/templates/hono",
		"https://neon.com/docs/functions/templates/hono#deploy",
		"https://neon.com/docs/functions/templates/hono?utm_source=agent",
		"https://neon.com:443/docs/functions/templates/hono",
	])("reads %j as the page's slug", async (slug) => {
		requests.length = 0;
		const { data } = await tools["docs.get"].execute({ slug });
		expect(requests).toEqual([HONO]);
		expect(data.url).toBe(`${base}${HONO}`);
	});

	test("reads a page by the URL it returned", async () => {
		const first = await tools["docs.get"].execute({
			slug: "docs/changelog",
		});
		const again = await tools["docs.get"].execute({ slug: first.data.url });
		expect(again.data).toEqual(first.data);
	});

	test.each([
		"guides/pgAdmin4-hosted-postgres",
		"docs/auth/migrate/from-auth-v0.1",
		"docs/extensions/pg_stat_statements",
		"docs/changelog/2026-10-30",
	])("requests slug %j as written", async (slug) => {
		requests.length = 0;
		await expect(tools["docs.get"].execute({ slug })).rejects.toThrow(
			`Doc page not found: "${slug}.md"`,
		);
		expect(requests).toEqual([`/${slug}.md`]);
	});

	test.each([
		["docs/functions/templates/hono\u0000", CONTROL],
		["docs/functions\n/templates/hono", CONTROL],
		["docs/functions/templates/hono\u007f", CONTROL],
		["https://example.com/docs/functions/templates/hono", FOREIGN],
		["https://neon.com.example.com/docs/x", FOREIGN],
		["file:///etc/passwd", FOREIGN],
		["javascript:alert(1)", FOREIGN],
		["%2e%2e/%2e%2e/etc/passwd", SHAPE],
		["docs/%00functions", SHAPE],
		["docs/hono%zz", SHAPE],
		["../etc/passwd", SHAPE],
		["docs/../../etc/passwd", SHAPE],
		["docs//functions", SHAPE],
		["docs/.env", SHAPE],
		["docs/functions templates", SHAPE],
		["//evil.example/docs", SHAPE],
		["", EMPTY],
		["   ", EMPTY],
		["/", EMPTY],
		["https://neon.com/", EMPTY],
	])("rejects %j before fetching: %s", async (slug, reason) => {
		requests.length = 0;
		const result = tools["docs.get"].execute({ slug });
		await expect(result).rejects.toBeInstanceOf(NeonToolCallerError);
		await expect(result).rejects.toThrow(
			`: ${reason.replace("<base>", base)}. ${ACCEPTED_FORMS}`,
		);
		expect(requests).toEqual([]);
	});

	test("names only neon.com and neon.tech with the default base URL", async () => {
		const result = createNeonTools({ tools: ["docs.get"] as const })[
			"docs.get"
		].execute({ slug: "https://example.com/docs/guides/prisma" });
		await expect(result).rejects.toThrow(
			`: only neon.com and neon.tech URLs are accepted. ${ACCEPTED_FORMS}`,
		);
	});

	test("quotes the slug with everything outside printable ASCII escaped", async () => {
		await expect(
			tools["docs.get"].execute({
				slug: "docs/x\u0000\u007f\u0085\u202e",
			}),
		).rejects.toThrow(
			'Invalid doc slug "docs/x\\u0000\\u007f\\u0085\\u202e": control characters',
		);
	});

	test("reports a path neon.com's firewall denies as the caller's mistake", async () => {
		const result = tools["docs.get"].execute({ slug: "/etc/passwd" });
		await expect(result).rejects.toBeInstanceOf(NeonToolCallerError);
		await expect(result).rejects.toThrow(
			`neon.com's firewall refused "etc/passwd.md", which is not a docs page. ${ACCEPTED_FORMS}`,
		);
	});

	test("reports any other 403 as a server failure", async () => {
		const result = tools["docs.get"].execute({ slug: "docs/forbidden" });
		await expect(result).rejects.not.toBeInstanceOf(NeonToolCallerError);
		await expect(result).rejects.toThrow(
			'Failed to fetch doc page "docs/forbidden.md": 403',
		);
	});
});
