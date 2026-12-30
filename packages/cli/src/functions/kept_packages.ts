import coerce from "semver/functions/coerce.js";
import lt from "semver/functions/lt.js";
import {
	declaredRange,
	installedVersion,
	splitPin,
} from "../utils/package_manager.js";

export type KeptPackage = {
	name: string;
	/** The installed version, or the range in package.json when it isn't installed. */
	version: string;
	pinned: string;
	isOlder: boolean;
};

/** Those of the `name@version` pins whose package `dir` declares, in the version it has. */
export const keptPackages = (
	dir: string,
	pins: readonly string[],
): KeptPackage[] =>
	pins.flatMap((pin) => {
		const { name, pinned } = splitPin(pin);
		const range = declaredRange(dir, name);
		if (range === undefined) return [];
		const version = installedVersion(dir, name) ?? range;
		// Not every range has a version, such as `workspace:*`.
		const comparable = coerce(version, { includePrerelease: true });
		const isOlder = comparable !== null && lt(comparable, pinned);
		return { name, version, pinned, isOlder };
	});
