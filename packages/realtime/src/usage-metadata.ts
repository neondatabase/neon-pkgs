import pkg from "../package.json" with { type: "json" };

/** Exact package version used only for server compatibility checks. */
export const REALTIME_CLIENT_VERSION: string = pkg.version;

/** Release cohort emitted by the 0.2 SDK. Keep this catalog bounded. */
export const REALTIME_RELEASE_LINE = "0.2" as const;

/** SDK family emitted by the JavaScript client and server packages. */
export const REALTIME_SDK = "javascript" as const;

/** Client integrations recognized by Realtime usage telemetry. */
export type RealtimeWrapper = "durable_streams" | "tanstack_db";

/** Drop unsupported runtime values before they reach connection metadata. */
export function normalizeWrapper(value: unknown): RealtimeWrapper | undefined {
	return value === "durable_streams" || value === "tanstack_db"
		? value
		: undefined;
}

/** Opaque wire payload so connection metadata can grow without protocol changes. */
export function clientMetadata(wrapper?: RealtimeWrapper): string {
	return JSON.stringify({
		sdk: REALTIME_SDK,
		release_line: REALTIME_RELEASE_LINE,
		version: REALTIME_CLIENT_VERSION,
		wrapper: normalizeWrapper(wrapper),
	});
}
