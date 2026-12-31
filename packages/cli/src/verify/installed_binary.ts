import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * The file behind a command of a package in the closest `node_modules`. Not through `require`,
 * which also searches NODE_PATH, and pnpm sets that to the packages of the CLI.
 */
export const installedBinary = (
	cwd: string,
	packageName: string,
	binary: string,
): string | undefined => {
	const directory = join(cwd, "node_modules", packageName);
	const manifest = join(directory, "package.json");
	if (!existsSync(manifest)) {
		const parent = dirname(cwd);
		return parent === cwd
			? undefined
			: installedBinary(parent, packageName, binary);
	}
	const { bin }: { bin?: Record<string, string> } = JSON.parse(
		readFileSync(manifest, "utf8"),
	);
	const path = bin?.[binary];
	return path === undefined ? undefined : join(directory, path);
};
