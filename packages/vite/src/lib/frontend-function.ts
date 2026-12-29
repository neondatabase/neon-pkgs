import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants } from "node:zlib";
import { lookup } from "mrmime";
import type { FrontendFile } from "../frontend.js";

/** Smaller files can grow when they are compressed. */
const MIN_COMPRESSED_SIZE = 1024;
/** The highest level, 11, takes about three times as long for files that are 2% smaller. */
const BROTLI = { params: { [constants.BROTLI_PARAM_QUALITY]: 10 } };
const COMPRESSIBLE = /^text\/|[/+](?:javascript|json|xml|wasm)\b|^font\/[ot]tf/;

/**
 * Writes a Function to `target` that serves every file in `directory`. The files are part of
 * the module, because a deployed Function is a single bundle. With `server`, the module that a
 * framework built to render the pages, that one answers every page request without a file.
 */
export async function writeFrontendFunction({
	directory,
	hashed,
	server,
	singlePage,
	target,
}: {
	directory: string;
	hashed: ReadonlySet<string>;
	server?: { directory: string; entry: string } | undefined;
	singlePage: boolean;
	target: string;
}): Promise<void> {
	const isServerCode = (path: string) =>
		server !== undefined && isInside(server.directory, path);
	if (isServerCode(directory)) {
		throw new Error(
			`The build wrote the server and the files for browsers to ${directory}. Give them separate directories, because everybody can read the second one.`,
		);
	}
	const files: Record<string, FrontendFile> = {};
	const entries = await readdir(directory, {
		recursive: true,
		withFileTypes: true,
	});
	for (const entry of entries) {
		const path = join(entry.parentPath, entry.name);
		if (!entry.isFile() || path === target || isServerCode(path)) continue;
		const name = relative(directory, path).split(sep).join("/");
		files[`/${name}`] = await describeFile(name, path, hashed.has(name));
	}
	if (!server && !files["/index.html"]) {
		throw new Error(`The build wrote no index.html to ${directory}`);
	}

	await mkdir(dirname(target), { recursive: true });
	await writeFile(
		target,
		server
			? `import { serveFrontend } from "@neon/vite/frontend";
import server from ${JSON.stringify(importPath(dirname(target), join(server.directory, server.entry)))};

const files = ${JSON.stringify(files)};

export default serveFrontend({ files, render: (request) => server.fetch(request) });
`
			: `import { serveFrontend } from "@neon/vite/frontend";

export default serveFrontend(${JSON.stringify({ files, singlePage })});
`,
	);
}

const isInside = (directory: string, path: string) =>
	path === directory || path.startsWith(`${directory}${sep}`);

const importPath = (from: string, to: string) =>
	`./${relative(from, to).split(sep).join("/")}`;

async function describeFile(
	name: string,
	path: string,
	immutable: boolean,
): Promise<FrontendFile> {
	const content = await readFile(path);
	const mediaType = lookup(name) ?? "application/octet-stream";
	const isText = /^text\/|javascript|json|xml/.test(mediaType);
	const compress =
		COMPRESSIBLE.test(mediaType) && content.length >= MIN_COMPRESSED_SIZE;
	return {
		type: isText ? `${mediaType}; charset=utf-8` : mediaType,
		etag: createHash("sha256")
			.update(content)
			.digest("base64url")
			.slice(0, 22),
		...(immutable ? { immutable } : {}),
		...(compress ? { brotli: true } : {}),
		body: (compress
			? await promisify(brotliCompress)(content, BROTLI)
			: content
		).toString("base64"),
	};
}
