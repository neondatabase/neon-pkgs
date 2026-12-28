import { defineConfig } from "@neon/config/v1";

export default defineConfig({
	functions: { chat: { name: "Chat", source: "functions/chat.ts" } },
});
