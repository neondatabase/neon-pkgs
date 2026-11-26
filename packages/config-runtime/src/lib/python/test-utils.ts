import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isPlatformError } from "@neon/config";
import { expect } from "vitest";

/** Write files under `base`; a value of `null` makes a directory. */
export const writeTree = (
	base: string,
	files: Record<string, string | null>,
): void => {
	for (const [relative, contents] of Object.entries(files)) {
		const target = join(base, relative);
		if (contents === null) {
			mkdirSync(target, { recursive: true });
			continue;
		}
		mkdirSync(dirname(target), { recursive: true });
		writeFileSync(target, contents);
	}
};

/** The message of the `PlatformError` that `promise` must reject with. */
export const failure = async (promise: Promise<unknown>): Promise<string> => {
	const error = await promise.then(
		() => {
			throw new Error("expected a rejection");
		},
		(err: unknown) => err,
	);
	expect(isPlatformError(error)).toBe(true);
	return (error as Error).message;
};
