import { spawn } from "node:child_process";
import { SourceMap, type SourceMapPayload } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** A chunk of the build, as far as this reads it. */
interface Chunk {
	fileName: string;
	dynamicImports: string[];
	map?: unknown;
}

/** In a process of its own, because a module can keep it running, such as with a timer. */
const LOAD = `
for (const url of process.argv.slice(1)) {
	try {
		await import(url);
	} catch (error) {
		process.send(String(error?.stack ?? error), () => process.exit());
		await new Promise(() => {});
	}
}
process.exit();
`;

/**
 * Loads the modules that the server of Start needs for every page. One that fails, such as with
 * `window` at its top, would make every page answer 500 after a deploy that reports success.
 */
export async function checkServer({
	chunks,
	directory,
	entry,
	root,
}: {
	chunks: readonly Chunk[];
	directory: string;
	entry: Chunk;
	root: string;
}): Promise<void> {
	const urls = [entry.fileName, ...entry.dynamicImports].map(
		(name) => pathToFileURL(join(directory, name)).href,
	);
	const stack = await new Promise<string | undefined>((done, reject) => {
		const child = spawn(
			process.execPath,
			["--input-type=module", "--eval", LOAD, ...urls],
			{ stdio: ["ignore", "ignore", "ignore", "ipc"], timeout: 10_000 },
		);
		child.once("message", (sent) => done(String(sent)));
		child.once("error", reject);
		child.once("exit", (code) =>
			done(
				code === 0
					? undefined
					: "Error: It ended the process, or took longer than 10 seconds",
			),
		);
	});
	if (stack === undefined) return;
	const [message] = stack.split(/\n\s+at /);
	const place = placeOf(stack, chunks, directory);
	throw new Error(
		`${place ? relative(root, place) : "A module"} fails on the server: ${message}. Every page loads it, so every page would answer 500. What only a browser has, such as \`window\`, belongs in an effect or an event handler.`,
	);
}

/** The file, line and column of the source where an error was thrown, the app's own first. */
function placeOf(
	stack: string,
	chunks: readonly Chunk[],
	directory: string,
): string | undefined {
	const places: string[] = [];
	for (const [, url = "", line, column] of stack.matchAll(
		/(file:\/\/[^\s()]+?):(\d+):(\d+)/g,
	)) {
		const file = fileURLToPath(url);
		const chunk = chunks.find(
			({ fileName }) => join(directory, fileName) === file,
		);
		if (!isSourceMap(chunk?.map)) continue;
		const found = new SourceMap(chunk.map).findEntry(
			Number(line) - 1,
			Number(column) - 1,
		);
		if (!("originalSource" in found)) continue;
		const source = resolve(dirname(file), found.originalSource);
		places.push(
			`${source}:${found.originalLine + 1}:${found.originalColumn + 1}`,
		);
	}
	return places.find((place) => !place.includes("node_modules")) ?? places[0];
}

const isSourceMap = (map: unknown): map is SourceMapPayload =>
	typeof map === "object" && map !== null && "mappings" in map;
