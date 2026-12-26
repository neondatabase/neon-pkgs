import type { Config } from "@neon/config/v1";

/**
 * The policy without a function for `preview.realtime.allowedOrigins`; Realtime stays on. For
 * commands that read other parts of `neon.ts`: `neon dev` and `@neon/vite` resolve it for a
 * made-up branch, which the function must not see, and no env variable depends on the list.
 */
export function withoutOriginsFunction(config: Config): Config {
	const realtime = config.preview?.realtime;
	if (
		typeof realtime !== "object" ||
		typeof realtime.allowedOrigins !== "function"
	) {
		return config;
	}
	return { ...config, preview: { ...config.preview, realtime: {} } };
}
