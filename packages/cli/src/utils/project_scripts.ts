import {
	dependsOn,
	formatScriptCommand,
	resolvePackageManager,
} from "./package_manager.js";

/**
 * The commands, to run in `dir`, for the scripts of an app with `@neon/vite`. Its dev server runs the Functions, and
 * its setup and deploy do more than the CLI, such as writing a variable that neon.ts requires, so
 * `neon dev` and `neon deploy` can fail there. In another project a script with one of these names
 * can do anything, so there are none.
 */
export const projectScripts = (
	dir: string,
): { setup?: string; dev?: string; deploy?: string } => {
	if (!dependsOn(dir, "@neon/vite")) return {};
	const pm = resolvePackageManager(dir);
	return {
		setup: formatScriptCommand(pm, dir, "setup"),
		dev: formatScriptCommand(pm, dir, "dev"),
		deploy: formatScriptCommand(pm, dir, "deploy"),
	};
};
