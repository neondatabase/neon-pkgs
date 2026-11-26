import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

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
