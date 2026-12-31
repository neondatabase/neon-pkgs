import type { Client } from "../client/client/index.js";
import { type NeonConfig, resolveConfig } from "./config.js";
import { type CallOptions, RequestContext } from "./context.js";
import { type ApiRequest, apiRequest } from "./request.js";
import { ApiKeys, Regions, User } from "./resources/account.js";
import { AiGateway } from "./resources/ai-gateway.js";
import { Auth } from "./resources/auth.js";
import { Branches } from "./resources/branches.js";
import { Consumption } from "./resources/consumption.js";
import { Credentials } from "./resources/credentials.js";
import { Functions } from "./resources/functions.js";
import { Incidents } from "./resources/incidents.js";
import { Logs } from "./resources/logs.js";
import { Operations } from "./resources/operations.js";
import { Organizations } from "./resources/organizations.js";
import { Postgres } from "./resources/postgres.js";
import { Projects } from "./resources/projects.js";
import { Realtime } from "./resources/realtime.js";
import { Snapshots } from "./resources/snapshots.js";
import { Storage } from "./resources/storage.js";
import { Triggers } from "./resources/triggers.js";
import type { Outcome } from "./result.js";

/**
 * The ergonomic Neon client. Resource namespaces wrap the raw operations with auth-once,
 * retries, the `{ data, error }` envelope, optional readiness polling, and typed errors.
 * Drop to the raw layer any time via `.client`.
 *
 * `projects` and `branches` are top-level; the Postgres data plane (compute endpoints,
 * roles, databases, the Data API, connection strings) is grouped under `postgres` so
 * future top-level namespaces (e.g. functions, object storage) stay unambiguous.
 *
 * `DThrow` defaults to `false`, matching `createNeonClient`. Use `NeonClient<true>` for a
 * client created with `throwOnError: true`.
 */
export interface NeonClient<DThrow extends boolean = false> {
	readonly projects: Projects<DThrow>;
	readonly branches: Branches<DThrow>;
	readonly postgres: Postgres<DThrow>;
	readonly storage: Storage<DThrow>;
	readonly functions: Functions<DThrow>;
	readonly triggers: Triggers<DThrow>;
	readonly credentials: Credentials<DThrow>;
	readonly aiGateway: AiGateway<DThrow>;
	readonly realtime: Realtime<DThrow>;
	/**
	 * Branch log queries and discovery; `query` accepts filters or raw LogQL, and
	 * `loki` returns native Loki responses.
	 */
	readonly logs: Logs<DThrow>;
	readonly snapshots: Snapshots<DThrow>;
	readonly operations: Operations<DThrow>;
	readonly auth: Auth<DThrow>;
	readonly consumption: Consumption<DThrow>;
	readonly apiKeys: ApiKeys<DThrow>;
	readonly organizations: Organizations<DThrow>;
	readonly regions: Regions<DThrow>;
	readonly user: User<DThrow>;
	/** neonstatus.com. Reads a public status API and sends no API key. */
	readonly incidents: Incidents<DThrow>;
	/**
	 * Any API route with this client's auth, deadline, retries, and typed errors. For
	 * routes no namespace covers; it never polls operations.
	 */
	request(request: ApiRequest): Promise<Outcome<unknown, DThrow>>;
	request<Throw extends boolean = DThrow>(
		request: ApiRequest,
		opts: CallOptions<Throw>,
	): Promise<Outcome<unknown, Throw>>;
	/**
	 * The underlying configured raw client. Pass it to any raw function
	 * (`import { raw } from "@neon/sdk"`) to reuse this client's auth + base URL.
	 */
	readonly client: Client;
}

/**
 * Create an ergonomic Neon client.
 *
 * @example
 * ```ts
 * import { createNeonClient } from "@neon/sdk";
 *
 * const neon = createNeonClient({ apiKey: process.env.NEON_API_KEY! });
 * const { data, error } = await neon.projects.list().all();
 * ```
 */
export function createNeonClient<Throw extends boolean = false>(
	config: NeonConfig<Throw>,
): NeonClient<Throw> {
	const ctx = new RequestContext(resolveConfig(config));
	function request(request: ApiRequest): Promise<Outcome<unknown, Throw>>;
	function request<T extends boolean = Throw>(
		request: ApiRequest,
		opts: CallOptions<T>,
	): Promise<Outcome<unknown, T>>;
	function request(
		request: ApiRequest,
		opts?: CallOptions,
	): Promise<unknown> {
		return apiRequest(ctx, request, opts);
	}
	return {
		projects: new Projects<Throw>(ctx),
		branches: new Branches<Throw>(ctx),
		postgres: new Postgres<Throw>(ctx),
		storage: new Storage<Throw>(ctx),
		functions: new Functions<Throw>(ctx),
		triggers: new Triggers<Throw>(ctx),
		credentials: new Credentials<Throw>(ctx),
		aiGateway: new AiGateway<Throw>(ctx),
		realtime: new Realtime<Throw>(ctx),
		logs: new Logs<Throw>(ctx),
		snapshots: new Snapshots<Throw>(ctx),
		operations: new Operations<Throw>(ctx),
		auth: new Auth<Throw>(ctx),
		consumption: new Consumption<Throw>(ctx),
		apiKeys: new ApiKeys<Throw>(ctx),
		organizations: new Organizations<Throw>(ctx),
		regions: new Regions<Throw>(ctx),
		user: new User<Throw>(ctx),
		incidents: new Incidents<Throw>(ctx),
		request,
		client: ctx.client,
	};
}
