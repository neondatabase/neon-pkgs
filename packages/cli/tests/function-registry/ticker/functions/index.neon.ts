import { defineConfig } from "@neon/config/v1";

export default defineConfig({
	aiGateway: true,
	preview: { realtime: true },
	functions: {
		ticker: { name: "Ticker", source: "./index.ts" },
	},
	triggers: {
		tick: {
			type: "schedule",
			function: "ticker",
			cron: "* * * * *",
			functionPath: "/tick",
		},
	},
});
