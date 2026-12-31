import { once } from "node:events";
import { type IncomingMessage, request } from "node:http";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { pathToFileURL } from "node:url";
import { build } from "vite";
import { expect, test } from "vitest";
import { copyFixture, startApp, viteConfig } from "./app";

type Answer = "page" | "file" | 404;
type Headers = Record<string, string>;

const navigation = {
	accept: "text/html,application/xhtml+xml,*/*;q=0.8",
	"sec-fetch-dest": "document",
};
const any = { accept: "*/*" };
const from = (destination: string, accept = "*/*") => ({
	accept,
	"sec-fetch-dest": destination,
});

const requests: [path: string, headers: Headers, answer: Answer][] = [
	// Browsers name text/html. curl and tools that preview links often don't.
	["/", any, "page"],
	["/projects/1", navigation, "page"],
	["/projects/1", any, "page"],
	["/projects/1", {}, "page"],
	["/projects/1", { accept: "" }, "page"],
	["/projects/", any, "page"],
	["/v1.2/projects", any, "page"],
	["/projects/1", from("empty", "text/html"), "page"],

	// Who asks for something else must not get HTML.
	["/", from("empty"), "page"],
	["/index.html", from("empty"), "page"],
	["/projects/1", { accept: "application/json" }, 404],
	["/projects/1", { accept: "application/xml" }, 404],
	["/projects/1", from("empty"), 404],
	["/widget", from("script"), 404],
	["/avatar", from("image", "image/webp,*/*;q=0.8"), 404],

	// A page that is open during a deploy asks for files that are gone.
	["/assets/old.js", from("script"), 404],
	["/assets/old.js", any, 404],
	["/assets/old.js", {}, 404],
	["/assets/old.js", navigation, 404],
	["/assets/old.css", { accept: "text/css,*/*;q=0.1" }, 404],
	["/favicon.ico", any, 404],
	["/assets/old%2Ejs?v=1", any, 404],
	["/missing.html", navigation, 404],
	["/robots.txt", any, "file"],

	// A route can end like a file.
	["/users/ana.smith", navigation, 404],
	["/users/ana.smith/", navigation, "page"],
];

const describeAnswer = (status: number | undefined, body: string) => {
	if (status !== 200) return status;
	return body.includes("<title>Fixture</title>") ? "page" : "file";
};

/** `fetch` always sends `Accept`. */
async function send(url: string, headers: Headers, method = "GET") {
	const sent = request(url, { agent: false, headers, method }).end();
	const [response]: IncomingMessage[] = await once(sent, "response");
	if (!response) throw new Error("No response");
	return { status: response.statusCode, body: await text(response) };
}

test("the web Function and Vite's dev server answer the same requests with the page", async () => {
	const root = await copyFixture();
	await build(viteConfig(root));
	const web = await import(pathToFileURL(join(root, "dist/web.mjs")).href);
	const deployed = (path: string, headers: Headers, method = "GET") =>
		web.default(
			new Request(`https://app.example.com${path}`, { headers, method }),
		) as Response;
	const { origin } = await startApp(root);

	const answers = [];
	for (const [path, headers] of requests) {
		const built = deployed(path, headers);
		const dev = await send(`${origin}${path}`, headers);
		answers.push({
			path,
			headers,
			deployed: describeAnswer(built.status, await built.text()),
			dev: describeAnswer(dev.status, dev.body),
		});

		const head = deployed(path, headers, "HEAD");
		expect(head.status).toBe(built.status);
		const devHead = await send(`${origin}${path}`, headers, "HEAD");
		expect(devHead).toEqual({ status: dev.status, body: "" });
	}
	expect(answers).toEqual(
		requests.map(([path, headers, answer]) => ({
			path,
			headers,
			deployed: answer,
			dev: answer,
		})),
	);

	const refused = await send(`${origin}/users/ana.smith`, navigation);
	expect(refused.body).toContain("end the path with a slash");

	// A cache may keep the page for one of these requests and must not use it for the other.
	for (const headers of [any, from("empty")]) {
		const vary = deployed("/projects/1", headers).headers.get("vary");
		expect(vary).toContain("accept, sec-fetch-dest");
	}
	// A file is the same for all of them, so a prefetched script can be used.
	for (const path of ["/", "/robots.txt"]) {
		expect(deployed(path, any).headers.get("vary")).toBe("accept-encoding");
	}
});
