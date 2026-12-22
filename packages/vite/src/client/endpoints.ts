import type { Wire } from "./wire.js";

/**
 * Tells `call` which API it calls. Declare it once:
 *
 * ```ts
 * import type { api } from "../shared/api";
 *
 * declare module "@neon/vite/client" {
 *   interface Register {
 *     api: typeof api;
 *   }
 * }
 * ```
 */
// biome-ignore lint/suspicious/noEmptyInterface: filled in by the app
export interface Register {}

type Values<T> = T[keyof T];

type Groups = Register extends { api: { readonly groups: infer Groups } }
	? Values<Groups>
	: never;

/** `[name, endpoint]` for every endpoint. A top-level group adds no prefix to the name. */
type Entry<Group> = Group extends {
	readonly identifier: infer Id extends string;
	readonly topLevel: infer TopLevel;
	readonly endpoints: infer Endpoints;
}
	? {
			[K in keyof Endpoints & string]: IsBinary<Endpoints[K]> extends true
				? never
				: [TopLevel extends true ? K : `${Id}.${K}`, Endpoints[K]];
		}[keyof Endpoints & string]
	: never;

/** `call` returns JSON or text, so it leaves out streams, upgrades and bytes. */
type IsBinary<Endpoint> = Endpoint extends {
	readonly "~Success":
		| { readonly mode: string }
		| { readonly protocol: string }
		| { readonly Type: Uint8Array };
}
	? true
	: false;

/** `<group>.<endpoint>` for each endpoint of the registered API. */
export type EndpointName = Entry<Groups>[0];

type EndpointOf<Name> = Extract<Entry<Groups>, [Name, unknown]>[1];

/** Each part of an endpoint holds a codec around the schema that the API declares. */
type Encoded<Codec> = Codec extends {
	readonly schema: { readonly Encoded: infer E };
}
	? Wire<E>
	: Codec extends { readonly Encoded: infer E }
		? Wire<E>
		: never;

type Part<Key extends string, Codec> = [Codec] extends [never]
	? unknown
	: {
			readonly [K in Key]: Codec extends { readonly Type: Multipart }
				? FormData
				: Encoded<Codec>;
		};

interface Multipart {
	readonly "~effect/Brand": {
		readonly "~effect/http-api/HttpApiSchema/Multipart": string;
	};
}

type InputOf<Endpoint> = Endpoint extends {
	readonly "~Params": infer Params;
	readonly "~Query": infer Query;
	readonly "~Payload": infer Payload;
	readonly "~Headers": infer Headers;
}
	? Part<"params", Params> &
			Part<"query", Query> &
			Part<"payload", Payload> &
			Part<"headers", Headers>
	: never;

/** What an endpoint takes: its `params`, `query`, `payload` and `headers`, as JSON. */
export type Input<Name extends EndpointName> = InputOf<EndpointOf<Name>>;

/** What an endpoint returns, as JSON. */
export type Result<Name extends EndpointName> =
	EndpointOf<Name> extends { readonly "~Success": infer Success }
		? // biome-ignore lint/suspicious/noConfusingVoidType: Effect's type for an empty response
			Success extends { readonly schema: { readonly Encoded: void } }
			? undefined
			: Encoded<Success>
		: never;

/** The names in `Name` whose endpoint takes an input. */
export type NeedsInput<Name extends EndpointName> = Name extends EndpointName
	? unknown extends Input<Name>
		? never
		: Name
	: never;
