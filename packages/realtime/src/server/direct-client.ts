import type { PostgreSQLParsers } from "../client/postgres/parsers.js";
import type { SealedLiveQuery } from "../client/sealed-query.js";
import type {
	AutoRenewingSubscription,
	MaterializedLiveQueryOptions,
	MaterializedLiveQuerySubscription,
	RawLiveQueryOptions,
	RawLiveQuerySubscription,
	RealtimeClient,
	RealtimeLogger,
	RealtimeLogLevel,
	WebSocketFactory,
	WebSocketLike,
} from "../client/types.js";
import type { RealtimeWrapper } from "../usage-metadata.js";
import {
	type ManagedDirectSubscription,
	manageDirectSubscription,
} from "./direct-subscription.js";

type DirectSubscription = ManagedDirectSubscription<
	RawLiveQuerySubscription<unknown>
>;

interface DirectLiveQueryClientOptions {
	readonly wrapper?: RealtimeWrapper;
	readonly url: string;
	readonly parsers?: PostgreSQLParsers;
	readonly logLevel?: RealtimeLogLevel;
	readonly logger?: RealtimeLogger;
}

/** Own the lazily loaded low-level client used by trusted subscriptions. */
export class DirectLiveQueryClient {
	private readonly subscriptions = new Set<DirectSubscription>();
	private client?: RealtimeClient;
	private clientPromise?: Promise<RealtimeClient>;
	private closed = false;

	constructor(private readonly options: DirectLiveQueryClientOptions) {
		if (!options.url) throw new Error("Realtime requires a WebSocket URL");
	}

	assertOpen(): void {
		if (this.closed) throw new Error("Realtime direct client is closed");
	}

	async subscribe<Row>(
		query: SealedLiveQuery<Row>,
		options:
			| MaterializedLiveQueryOptions<Row>
			| RawLiveQueryOptions<Row>
			| undefined,
		refreshQuery: () => Promise<SealedLiveQuery<Row>>,
	): Promise<
		MaterializedLiveQuerySubscription<Row> | RawLiveQuerySubscription<Row>
	> {
		this.assertOpen();
		const client = await this.getClient();
		const subscription = subscribeClient(
			client,
			query,
			refreshQuery,
			options,
		);
		let managed!: ManagedDirectSubscription<typeof subscription>;
		managed = manageDirectSubscription(subscription, () =>
			this.subscriptions.delete(managed as DirectSubscription),
		);
		this.subscriptions.add(managed as DirectSubscription);
		return managed.subscription;
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		for (const subscription of [...this.subscriptions]) {
			subscription.stopRefresh();
		}
		this.subscriptions.clear();
		this.client?.close();
	}

	private getClient(): Promise<RealtimeClient> {
		this.assertOpen();
		this.clientPromise ??= Promise.all([
			import("../client/realtime-client.js"),
			loadNodeWebSocket(),
		]).then(([module, NodeWebSocket]) => {
			this.assertOpen();
			const webSocketFactory: WebSocketFactory = (url, protocols) =>
				new NodeWebSocket(url, protocols) as WebSocketLike;
			const client = module.createRealtimeClientInternal({
				url: this.options.url,
				wrapper: this.options.wrapper,
				parsers: this.options.parsers,
				logLevel: this.options.logLevel,
				logger: this.options.logger,
				webSocketFactory,
			});
			this.client = client;
			return client;
		});
		return this.clientPromise;
	}
}

async function loadNodeWebSocket(): Promise<typeof import("ws").default> {
	try {
		return (await import("ws")).default;
	} catch (cause) {
		throw new Error(
			'Direct subscriptions require the optional peer dependency "ws". Install it in your application before calling createRealtime().',
			{ cause },
		);
	}
}

function subscribeClient<Row>(
	client: RealtimeClient,
	query: SealedLiveQuery<Row>,
	refreshQuery: () => Promise<SealedLiveQuery<Row>>,
	options?: MaterializedLiveQueryOptions<Row> | RawLiveQueryOptions<Row>,
):
	| AutoRenewingSubscription<MaterializedLiveQuerySubscription<Row>>
	| AutoRenewingSubscription<RawLiveQuerySubscription<Row>> {
	if (options?.materialize === false) {
		return client.subscribe(query, {
			...options,
			sealer: { seal: refreshQuery },
		});
	}
	return client.subscribe(query, {
		...options,
		sealer: { seal: refreshQuery },
	});
}
