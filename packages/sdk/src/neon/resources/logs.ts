import type { RequestContext } from "../context.js";
import { Loki } from "./loki.js";

/** Branch-scoped log queries and label discovery through the native Loki API. */
export class Logs<DThrow extends boolean> {
	readonly loki: Loki<DThrow>;

	constructor(ctx: RequestContext) {
		this.loki = new Loki<DThrow>(ctx);
	}
}
