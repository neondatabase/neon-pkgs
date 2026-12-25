import { asUser, call, functionUrl } from "@neon/vite/client";
import type { api } from "../shared/api";
import "./styles.css";
import logo from "./logo.svg?no-inline";

declare module "@neon/vite/client" {
	interface Register {
		api: typeof api;
	}
}

export { asUser, call, functionUrl, logo };

Object.assign(globalThis, { asUser, call, functionUrl, logo });
