import { spawn } from "node:child_process";
import { SourceMap, type SourceMapPayload } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** A chunk of the build, as far as this reads it. */
interface Chunk {
	fileName: string;
	moduleIds: string[];
	map?: unknown;
}

/** In a process of its own, because a module can keep it running, such as with a timer. */
const LOAD = `
for (const url of process.argv.slice(1)) {
	try {
		await import(url);
	} catch (error) {
		const isMissing = error instanceof ReferenceError;
		const stack = String(error?.stack ?? error);
		process.send({ isMissing, stack }, () => process.exit());
		await new Promise(() => {});
	}
}
process.exit();
`;

/**
 * Loads the modules that the server of Start needs for every page, which are the ones of its
 * `entries`. With `window` at the top of one, every page would answer 500 after a deploy that
 * reports success. Any other error is a warning, because the deployed Function can have variables
 * that the build doesn't.
 */
export async function checkServer({
	chunks,
	directory,
	entries,
	root,
	warn,
}: {
	chunks: readonly Chunk[];
	directory: string;
	entries: readonly string[];
	root: string;
	warn: (message: string) => void;
}): Promise<void> {
	const urls = chunks
		.filter(({ moduleIds }) => entries.some((id) => moduleIds.includes(id)))
		.map(({ fileName }) => pathToFileURL(join(directory, fileName)).href);
	const failure = urls.length > 0 ? await load(urls) : undefined;
	if (!failure) return;
	const [message] = failure.stack.split(/\n\s+at /);
	const place = placeOf(failure.stack, chunks, directory);
	const module = place
		? relative(root, place).split(sep).join("/")
		: "A module that every page loads";
	if (failure.isMissing) {
		throw new Error(
			`${module} fails on the server: ${message}. Every page loads it, so every page would answer 500. What only a browser has, such as \`window\`, belongs in an effect or an event handler.`,
		);
	}
	warn(
		`${module} fails when the build loads the server: ${message}. If it does after the deploy too, every page answers 500.`,
	);
}

interface Failure {
	/** Whether a name isn't defined, such as `window`. */
	isMissing: boolean;
	stack: string;
}

const load = (urls: readonly string[]) =>
	new Promise<Failure | undefined>((done, reject) => {
		const child = spawn(
			process.execPath,
			["--input-type=module", "--eval", LOAD, ...urls],
			{ stdio: ["ignore", "ignore", "ignore", "ipc"], timeout: 10_000 },
		);
		child.once("message", (sent) => {
			if (isFailure(sent)) done(sent);
		});
		child.once("error", reject);
		child.once("exit", (code) => {
			const stack =
				"It ended the process, or took longer than 10 seconds";
			done(code === 0 ? undefined : { isMissing: false, stack });
		});
	});

const isFailure = (sent: unknown): sent is Failure =>
	typeof sent === "object" && sent !== null && "stack" in sent;

/** The file, line and column of the source where an error was thrown, the app's own first. */
function placeOf(
	stack: string,
	chunks: readonly Chunk[],
	directory: string,
): string | undefined {
	const places: string[] = [];
	for (const [, url = "", line, column] of stack.matchAll(
		/(file:\/\/.+?):(\d+):(\d+)/g,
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
