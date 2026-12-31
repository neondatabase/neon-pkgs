import type { api } from "../shared/api";

declare module "@neon/vite/client" {
	interface Register {
		api: typeof api;
	}
}
