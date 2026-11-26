import { ErrorCode, PlatformError } from "@neon/config";

/**
 * The error for a python314 function, which neon.ts can declare before this version can
 * deploy or run it. Kept on its own so the deploy path can refuse one without loading the
 * Node bundler.
 */
export function pythonNotSupportedError(slug: string): PlatformError {
	return new PlatformError(
		ErrorCode.FeatureUnavailable,
		`Function "${slug}" is a python314 function. Python functions aren't supported in this version yet.`,
	);
}
