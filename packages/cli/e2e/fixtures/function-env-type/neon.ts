import { defineConfig } from "@neon/config/v1";

// TOKEN_DECLARATION picks TOKEN's declaration per deploy, so one policy walks a secret
// through removal into a config variable. function-env-type.e2e.test.ts.
const token = {
	secret: { value: process.env.TOKEN, required: true },
	removed: { value: undefined, required: false },
	config: { value: process.env.TOKEN, required: true, type: "config" },
} as const;

export default defineConfig({
	functions: {
		gamma: {
			name: "function env type gamma",
			source: "./gamma.ts",
			env: {
				REGION: {
					value: process.env.REGION,
					required: true,
					type: "config",
				},
				TOKEN:
					process.env.TOKEN_DECLARATION === "config"
						? token.config
						: process.env.TOKEN_DECLARATION === "removed"
							? token.removed
							: token.secret,
			},
		},
	},
});
