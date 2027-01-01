/** The rule the platform enforces on function slugs, so a bad one fails before any write. */
export const FUNCTION_SLUG_PATTERN = /^[a-z0-9]{1,20}$/;

export const FUNCTION_SLUG_HELP =
	"Use 1-20 lowercase letters and digits (no hyphens or other characters).";

const slugCharacters = (value: string): string =>
	value.toLowerCase().replace(/[^a-z0-9]/g, "");

export const deriveFunctionSlug = (value: string): string =>
	slugCharacters(value).slice(0, 20);

/** True when `deriveFunctionSlug(value)` drops characters to fit the 20-character limit. */
export const derivedSlugIsTruncated = (value: string): boolean =>
	slugCharacters(value).length > 20;
