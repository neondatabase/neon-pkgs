import { readFile } from "node:fs/promises";
import type { ServerOptions } from "node:https";
import { resolve } from "node:path";

/** Reads `server.https` as Vite does: a string is the path of a file, or else its content. */
export async function readHttps(
	options: ServerOptions | undefined,
): Promise<ServerOptions | undefined> {
	if (!options) return undefined;
	const read = async <T>(value: T) =>
		typeof value === "string"
			? readFile(resolve(value)).catch(() => value)
			: value;
	const [ca, cert, key, pfx] = await Promise.all([
		read(options.ca),
		read(options.cert),
		read(options.key),
		read(options.pfx),
	]);
	return { ...options, ca, cert, key, pfx };
}
