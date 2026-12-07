import { defineConfig } from "@neon/config/v1";

export default defineConfig({
	functions: {
		cleanup: { name: "Clean up uploads", source: "./cleanup.ts" },
	},
	buckets: {
		uploads: { access: "private" },
	},
	triggers: {
		"cleanup-uploads": {
			type: "schedule",
			function: "cleanup",
			cron: "0 * * * *",
		},
	},
});
