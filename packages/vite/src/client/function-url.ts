import { functions } from "virtual:neon/functions";

/**
 * The URL of a Function in `neon.ts`, without a trailing slash. It is on localhost in
 * development. In a build it belongs to the branch that was linked when the build ran.
 */
export function functionUrl(slug: string): string {
	const url = functions[slug];
	if (url === undefined) {
		throw new TypeError(
			`functionUrl: neon.ts has no Function "${slug}". It has: ${Object.keys(functions).join(", ")}.`,
		);
	}
	return url;
}
