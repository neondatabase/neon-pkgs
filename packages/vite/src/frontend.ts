/**
 * `@neon/vite/frontend`: the runtime of the Function that the build writes for `web`. The
 * generated module imports it, so nothing else has to.
 */
import { brotliDecompressSync, gzipSync } from "node:zlib";
import { compressPage } from "./lib/compress-page.js";
import { asksForPage, isPageRequest } from "./lib/is-page-request.js";

export interface FrontendFile {
	/** The `Content-Type`. */
	type: string;
	etag: string;
	/** The name changes with the content, so a browser can keep the file forever. */
	immutable?: boolean;
	/** `body` is compressed with brotli. */
	brotli?: boolean;
	/** Base64. */
	body: string;
}

export interface Frontend {
	/** By path, such as `/index.html`. */
	files: Record<string, FrontendFile>;
	/** Answers a page request for an unknown path with `/index.html`. */
	singlePage: boolean;
}

/** A frontend whose pages a server renders. */
export interface RenderedFrontend extends Pick<Frontend, "files"> {
	/** Answers every page request without a file. */
	render: (request: Request) => Response | Promise<Response>;
}

/** Returns a request handler that serves the files of a built frontend. */
export function serveFrontend(
	frontend: Frontend,
): (request: Request) => Response;
export function serveFrontend(
	frontend: RenderedFrontend,
): (request: Request) => Response | Promise<Response>;
export function serveFrontend({
	files,
	singlePage = false,
	render,
}: Pick<Frontend, "files"> & Partial<Frontend & RenderedFrontend>): (
	request: Request,
) => Response | Promise<Response> {
	const decode = once((file) => Buffer.from(file.body, "base64"));
	const plain = once(decompress);
	const gzip = once((file) => gzipSync(decompress(file)));
	const find = (path: string): FrontendFile | undefined => {
		for (const name of [path, `${path.replace(/\/$/, "")}/index.html`]) {
			if (Object.hasOwn(files, name)) return files[name];
		}
	};

	return (request) => {
		if (request.method !== "GET" && request.method !== "HEAD") {
			return new Response(null, {
				status: 405,
				headers: { allow: "GET, HEAD" },
			});
		}
		const path = decodePath(new URL(request.url).pathname);
		if (path === undefined) return new Response(null, { status: 400 });

		const asked = {
			accept: request.headers.get("accept") ?? undefined,
			destination: request.headers.get("sec-fetch-dest") ?? undefined,
		};
		const found = find(path);
		// The server knows its routes, so one of them can end like a file, such as /users/ana.smith.
		if (!found && render && (path === "/" || asksForPage(asked))) {
			return renderPage(request, render);
		}
		const file =
			found ??
			(singlePage && isPageRequest(path, asked)
				? files["/index.html"]
				: undefined);
		if (!file) {
			return new Response("Not found", {
				status: 404,
				headers: { vary: "accept, sec-fetch-dest" },
			});
		}

		// Weak, because the encodings of a file share it.
		const etag = `W/"${file.etag}"`;
		const headers = new Headers({
			"cache-control": file.immutable
				? "public, max-age=31536000, immutable"
				: "no-cache",
			"content-type": file.type,
			etag,
			vary: found
				? "accept-encoding"
				: "accept, sec-fetch-dest, accept-encoding",
			"x-content-type-options": "nosniff",
		});
		const known = request.headers.get("if-none-match")?.split(",") ?? [];
		if (known.some((tag) => tag.trim().replace(/^(W\/)?/, "W/") === etag)) {
			return new Response(null, { status: 304, headers });
		}

		const encoding = file.brotli ? preferredEncoding(request) : undefined;
		if (encoding) headers.set("content-encoding", encoding);
		const stored = !file.brotli || encoding === "br";
		const read = stored ? decode : encoding === "gzip" ? gzip : plain;
		const body = read(file);
		headers.set("content-length", String(body.size));
		return new Response(request.method === "HEAD" ? null : body, {
			headers,
		});
	};
}

async function renderPage(
	request: Request,
	render: RenderedFrontend["render"],
): Promise<Response> {
	// `asksForPage` has decided. A renderer can have a rule of its own for this header.
	const headers = new Headers(request.headers);
	headers.set("accept", "text/html");
	const page = await render(new Request(request, { headers }));
	const answer = compressPage(page, preferredEncoding(request));
	answer.headers.append("vary", "accept, sec-fetch-dest, accept-encoding");
	answer.headers.set("x-content-type-options", "nosniff");
	// The content can change with every request, so only a page that says so is kept. A failed
	// one has the header of its route too.
	if (page.status >= 500 || !answer.headers.has("cache-control")) {
		answer.headers.set("cache-control", "no-store");
	}
	return answer;
}

function decompress(file: FrontendFile): Buffer {
	return brotliDecompressSync(Buffer.from(file.body, "base64"));
}

/** Returns nothing when the client wants the plain file. */
function preferredEncoding(request: Request): "br" | "gzip" | undefined {
	const weights = new Map<string, number>();
	const accepted = request.headers.get("accept-encoding") ?? "";
	for (const entry of accepted.toLowerCase().split(",")) {
		const [name = "", weight = "q=1"] = entry.split(";");
		weights.set(name.trim(), Number(weight.replace("q=", "")));
	}
	const weigh = (name: string) => weights.get(name) ?? weights.get("*") ?? 0;
	const [best] = (["br", "gzip", "identity"] as const)
		.filter((name) => weigh(name) > 0)
		.sort((a, b) => weigh(b) - weigh(a));
	return best === "identity" ? undefined : best;
}

/** Reads a file on its first request only. A `Response` copies bytes and shares a `Blob`. */
function once(read: (file: FrontendFile) => Uint8Array) {
	const known = new Map<FrontendFile, Blob>();
	return (file: FrontendFile) => {
		const blob = known.get(file) ?? new Blob([Uint8Array.from(read(file))]);
		known.set(file, blob);
		return blob;
	};
}

function decodePath(path: string): string | undefined {
	try {
		return decodeURIComponent(path);
	} catch {
		return undefined;
	}
}
