import { defineConfig } from "@neon/config/v1";

export default defineConfig({
	functions: {
		web: { name: "Web", source: "dist/web.mjs" },
		api: {
			name: "API",
			source: "functions/api.ts",
			customDomains: ["api.example.com"],
			env: { GREETING: { value: process.env.GREETING, required: true } },
		},
		chat: { name: "Chat", source: "functions/chat.ts" },
	},
});
