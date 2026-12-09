import { defineConfig } from "@neon/config";

/**
 * Why `entrypoint` isn't one neon.ts accepts, or undefined when it is: checked by the same
 * schema `defineConfig` applies when neon.ts loads, so the message is the schema's own.
 */
export const entrypointProblem = (entrypoint: string): string | undefined => {
	try {
		defineConfig({
			functions: {
				check: {
					name: "check",
					source: ".",
					runtime: "python314",
					entrypoint,
				},
			},
		});
		return undefined;
	} catch (error) {
		return error instanceof Error
			? // Without the schema's own "entrypoint ", which every caller names its own way.
				error.message.replace(
					/^.*?functions\.check\.entrypoint: (entrypoint )?/s,
					"",
				)
			: String(error);
	}
};
