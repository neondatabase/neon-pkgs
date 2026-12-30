/**
 * Checks if the code is running in a browser environment
 * @returns true if in browser, false otherwise (e.g., Node.js)
 */
export const isBrowser = (): boolean => {
	return globalThis.window !== undefined && typeof document !== "undefined";
};

/**
 * Checks if the code runs on the main thread of a browser page, where `window` is the
 * global object and has a `document`.
 *
 * Everything else counts as a server, including runtimes that only look like a browser:
 * edge and worker runtimes have a `location` or `self` but no `document`, Deno can have
 * a `window`, and React Native has a `window` but no `document`.
 */
export const isBrowserPage = (): boolean => {
	return (
		!("Deno" in globalThis) &&
		typeof document !== "undefined" &&
		globalThis.window !== undefined &&
		globalThis.window === globalThis
	);
};

/**
 * Checks if BroadcastChannel API is available
 * Used for cross-tab authentication state synchronization
 * @returns true if BroadcastChannel is available (browser only)
 */
export const supportsBroadcastChannel = (): boolean => {
	return isBrowser() && globalThis.BroadcastChannel !== undefined;
};

/**
 * Checks if the code is running inside an iframe
 * Used to detect embedded contexts where OAuth redirect won't work
 * @returns true if in iframe, false otherwise
 */
export const isIframe = (): boolean => {
	if (!isBrowser()) return false;
	try {
		return globalThis.self !== globalThis.top;
	} catch {
		// If accessing globalThis.top throws (cross-origin), we're definitely in an iframe
		return true;
	}
};
