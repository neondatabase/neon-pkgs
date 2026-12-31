import { defineConfig } from "@neon/config/v1";

export default defineConfig({
	auth: true,
	functions: {
		send: { name: "Send", source: "./send.ts" },
	},
	triggers: {
		"daily-digest": {
			type: "schedule",
			function: "send",
			cron: "0 8 * * *",
		},
	},
});
