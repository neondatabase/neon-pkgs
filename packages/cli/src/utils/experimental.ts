/** Hidden commands and options that can change or go away in any release. Off by default. */
export const experimentalEnabled = (): boolean =>
	process.env.NEON_EXPERIMENTAL === "1";
