import { functions } from "virtual:neon/functions";

/**
 * The URL of a Function in `neon.ts`, without a trailing slash. It is on localhost in
 * development. In a build it is the value of `NEON_FUNCTION_<SLUG>_URL`, or belongs to the
 * branch that was linked when the build ran.
 */
export function functionUrl(slug: string): string {
	const url = knownUrl(slug);
	if (url === undefined) {
		const slugs = Object.keys(functions).join(", ") || "none";
		throw new TypeError(
			`functionUrl: neon.ts has no Function "${slug}". Its Functions: ${slugs}.`,
		);
	}
	return url;
}

/** Whether a URL has the origin of a Function. */
export const isFunctionUrl = (url: string): boolean =>
	Object.values(functions).some(
		(known) =>
			known !== null &&
			new URL(known === "/" ? location.origin : known).origin ===
				new URL(url).origin,
	);

/** The URL, or nothing when `neon.ts` has no such Function. */
export function knownUrl(slug: string): string | undefined {
	const url = functions[slug];
	if (url === null) {
		throw new TypeError(
			`The build did not know the URL of the Function "${slug}". Set NEON_FUNCTION_${slug.toUpperCase()}_URL for it.`,
		);
	}
	return url === "/" ? location.origin : url;
}
