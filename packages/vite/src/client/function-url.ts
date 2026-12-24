import { functions } from "virtual:neon/functions";

/**
 * The URL of a Function in `neon.ts`, without a trailing slash. It is on localhost in
 * development. In a build it is the public URL on the Neon branch that the build was for: the
 * first custom domain that `neon.ts` gives the Function there, and otherwise its Neon URL.
 */
export function functionUrl(slug: string): string {
	const url = knownUrl(slug);
	if (url === undefined) {
		const slugs = Object.keys(functions).join(", ") || "none";
		throw new TypeError(
			`functionUrl: neon.ts has no Function "${slug}" that a page calls. Those are: ${slugs}.`,
		);
	}
	return url;
}

/** Whether a URL has the origin of a Function. */
export const isFunctionUrl = (url: string): boolean =>
	Object.keys(functions).some(
		(slug) => new URL(functionUrl(slug)).origin === new URL(url).origin,
	);

/** The URL, or nothing when `neon.ts` has no such Function. */
export function knownUrl(slug: string): string | undefined {
	const url = functions[slug];
	return url === "/" ? location.origin : url;
}
