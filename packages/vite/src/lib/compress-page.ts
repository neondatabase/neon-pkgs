import { pipeline, Readable } from "node:stream";
import type { ReadableStream } from "node:stream/web";
import { constants, createBrotliCompress, createGzip } from "node:zlib";

/**
 * Compresses a page while it is rendered. Each part is sent as soon as it is ready, so a page
 * that waits for data shows the rest already.
 */
export function compressPage(
	page: Response,
	encoding: "br" | "gzip" | undefined,
): Response {
	const headers = new Headers(page.headers);
	const { body, status, statusText } = page;
	const isHtml = headers.get("content-type")?.startsWith("text/html");
	const isPlain = !headers.has("content-encoding");
	if (!body || !encoding || !isHtml || !isPlain) {
		return new Response(body, { headers, status, statusText });
	}
	const compressed =
		encoding === "gzip"
			? createGzip({ flush: constants.Z_SYNC_FLUSH })
			: createBrotliCompress({
					flush: constants.BROTLI_OPERATION_FLUSH,
					params: { [constants.BROTLI_PARAM_QUALITY]: 4 },
				});
	headers.set("content-encoding", encoding);
	headers.delete("content-length");
	// Ends both when rendering fails, and when the browser has left.
	pipeline(Readable.fromWeb(body as ReadableStream), compressed, () => {});
	return new Response(Readable.toWeb(compressed) as BodyInit, {
		headers,
		status,
		statusText,
	});
}
