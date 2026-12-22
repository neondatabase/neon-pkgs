/**
 * Optional Hono bindings for the framework-independent query sealing handler.
 * Hono is a type-only dependency; other entry points do not load its bindings.
 */
import type { Context, Env, Handler, TypedResponse } from "hono";
import type { JSONParsed } from "hono/utils/types";

import type {
	QuerySealingRequest,
	QuerySealingResponse,
} from "./client/sealing.js";
import {
	type QueryHandler,
	QueryRequestError,
} from "./server/query-handler.js";

type QueryErrorResponse = {
	readonly error: {
		readonly code: QueryRequestError["code"];
		readonly message: string;
	};
};

/**
 * Authenticate and construct the core handler for each request using Hono's
 * context. Reads JSON, dispatches through that handler, and retains envelope,
 * demand and live-row types for Hono RPC. Only envelope errors become 400
 * responses; application authentication, policy and sealing errors use the
 * app's normal Hono error handler.
 */
export function honoQueryHandler<
	Row,
	Demand,
	E extends Env = Env,
	P extends string = string,
>(
	create: (
		context: Context<E, P>,
	) => QueryHandler<Row, Demand> | Promise<QueryHandler<Row, Demand>>,
): Handler<
	E,
	P,
	{ in: { json: QuerySealingRequest<Demand> } },
	Promise<
		| TypedResponse<JSONParsed<QuerySealingResponse<Row>>, 200, "json">
		| TypedResponse<QueryErrorResponse, 400, "json">
	>
> {
	return async (context) => {
		const handle = await create(context);
		let body: unknown;
		try {
			body = await context.req.json();
		} catch {
			return context.json(
				{
					error: {
						code: "INVALID_QUERY_REQUEST" as const,
						message: "Expected a JSON query request",
					},
				},
				400,
			);
		}
		try {
			return context.json(await handle(body), 200);
		} catch (error) {
			if (!(error instanceof QueryRequestError)) throw error;
			return context.json(
				{ error: { code: error.code, message: error.message } },
				400,
			);
		}
	};
}
