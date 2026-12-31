import lt from "semver/functions/lt.js";
import valid from "semver/functions/valid.js";
import validRange from "semver/ranges/valid.js";
import {
	declaredRange,
	installedVersion,
	splitPin,
} from "../utils/package_manager.js";

export type KeptPackage = {
	name: string;
	/**
	 * The installed version, or the range in package.json when it isn't installed. Undefined when
	 * that is no range, because a URL there can hold a token.
	 */
	version?: string;
	pinned: string;
	isInstalled: boolean;
	/** The installed version is older than the pin. */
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
		const installed = installedVersion(dir, name);
		return {
			name,
			version: installed ?? (validRange(range) ? range : undefined),
			pinned,
			isInstalled: installed !== undefined,
			isOlder:
				installed !== undefined &&
				valid(installed) !== null &&
				lt(installed, pinned),
		};
	});
