import { mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const NPM_VERSIONS = fileURLToPath(
	new URL("../../../../tests/npm-versions/node_modules", import.meta.url),
);

/**
 * A new directory with `npm` and `npx` from a release pinned in `tests/npm-versions`, to put
 * first on PATH. The links point at npm's JS entry points because npm's `bin/npx` shell script
 * runs the npm installed next to `node` instead of its own. The caller removes the directory.
 */
export const pinnedNpmBin = (version: "10.9" | "11.13"): string => {
	const bin = mkdtempSync(join(tmpdir(), `neon-npm-${version}-`));
	const cli = join(NPM_VERSIONS, `npm-${version}`, "bin");
	symlinkSync(join(cli, "npm-cli.js"), join(bin, "npm"));
	symlinkSync(join(cli, "npx-cli.js"), join(bin, "npx"));
	return bin;
};
