import {
	type AutoRenewingSubscription,
	type LiveQuerySnapshot,
	type LiveQueryState,
	type MaterializedLiveQuerySubscription,
	QueryRefreshController,
	type RawLiveQueryUpdate,
	type RealtimeClient,
	type SealedLiveQuery,
} from "@neon/realtime/client";
import type { UseLiveQueryUtils } from "./types.js";

type SnapshotListener<Row> = (snapshot: LiveQuerySnapshot<Row>) => void;
type StateListener = (state: LiveQueryState) => void;
type UpdateListener<Row> = (update: RawLiveQueryUpdate<Row>) => void;

/** What `useLiveQuery()` needs from the store behind one logical query. */
export interface LiveQueryStore<Row> {
	readonly utils: UseLiveQueryUtils<Row>;
	readonly subscribe: (listener: () => void) => () => void;
	readonly getHookSnapshot: () => LiveQuerySnapshot<Row>;
	readonly getServerSnapshot: () => LiveQuerySnapshot<Row>;
	setRefreshCallback(
		refreshQuery: (() => Promise<SealedLiveQuery<Row>>) | undefined,
	): void;
}

const idleState: LiveQueryState = Object.freeze({
	status: "closed",
	error: undefined,
});
const idleSnapshot: LiveQuerySnapshot<never> = Object.freeze({
	...idleState,
	data: undefined,
});
const ignoreListener = (): (() => void) => () => {};
const rejectSkipped = (): Promise<never> =>
	Promise.reject(new Error("Live query is skipped"));

/**
 * Store for a skipped query (`useLiveQuery(null)`). It never subscribes, so
 * every hook that skips shares this one immutable instance and its snapshot.
 */
const idleStore: LiveQueryStore<never> = Object.freeze({
	utils: Object.freeze({
		getState: () => idleState,
		getSnapshot: () => idleSnapshot,
		awaitRows: rejectSkipped,
		onUpdate: ignoreListener,
		onStateChange: ignoreListener,
		onChange: ignoreListener,
		awaitTxId: rejectSkipped,
		renew: rejectSkipped,
	}),
	subscribe: ignoreListener,
	getHookSnapshot: () => idleSnapshot,
	getServerSnapshot: () => idleSnapshot,
	setRefreshCallback: () => {},
});

/** Return the shared store used while a query is skipped. */
export function idleLiveQueryStore<Row>(): LiveQueryStore<Row> {
	return idleStore as unknown as LiveQueryStore<Row>;
}

export class ReactLiveQueryStore<Row> implements LiveQueryStore<Row> {
	private readonly reactListeners = new Set<() => void>();
	private readonly snapshotListeners = new Set<SnapshotListener<Row>>();
	private readonly stateListeners = new Set<StateListener>();
	private readonly updateListeners = new Set<UpdateListener<Row>>();
	private readonly initialSnapshot: LiveQuerySnapshot<Row>;
	private query: SealedLiveQuery<Row>;
	private refreshQuery?: () => Promise<SealedLiveQuery<Row>>;
	private stopRenewing?: () => void;
	private subscription?: AutoRenewingSubscription<
		MaterializedLiveQuerySubscription<Row>
	>;
	private detachForwarders?: () => void;
	private snapshot: LiveQuerySnapshot<Row>;
	private hookSnapshot: LiveQuerySnapshot<Row>;

	readonly utils: UseLiveQueryUtils<Row>;

	constructor(
		private readonly client: RealtimeClient,
		query: SealedLiveQuery<Row>,
		initialData?: readonly Row[],
	) {
		this.query = query;
		this.initialSnapshot = Object.freeze({
			status: "connecting",
			error: undefined,
			data:
				initialData === undefined
					? undefined
					: Object.freeze([...initialData]),
		});
		this.snapshot = this.initialSnapshot;
		this.hookSnapshot = this.initialSnapshot;
		this.utils = Object.freeze({
			getState: this.getState,
			getColumns: () => this.subscription?.getColumns(),
			getSnapshot: this.getSnapshot,
			awaitRows: this.awaitRows,
			onUpdate: this.onUpdate,
			onStateChange: this.onStateChange,
			onChange: this.onChange,
			awaitTxId: this.awaitTxId,
			renew: this.renew,
		});
	}

	setRefreshCallback(
		refreshQuery: (() => Promise<SealedLiveQuery<Row>>) | undefined,
	): void {
		if (this.refreshQuery === refreshQuery) return;
		const wasEnabled = this.refreshQuery !== undefined;
		this.refreshQuery = refreshQuery;
		// The stable sealer reads the current callback; identity changes must not
		// discard a successful request that is already in flight.
		if (wasEnabled && refreshQuery) return;
		this.stopRenewing?.();
		this.stopRenewing = refreshQuery
			? this.subscription?.autoRenew()
			: undefined;
	}

	subscribe = (listener: () => void): (() => void) => {
		this.reactListeners.add(listener);
		if (this.reactListeners.size === 1) this.open();
		let active = true;
		return () => {
			if (!active) return;
			active = false;
			this.reactListeners.delete(listener);
			if (this.reactListeners.size === 0) this.close();
		};
	};

	getHookSnapshot = (): LiveQuerySnapshot<Row> => this.hookSnapshot;

	getServerSnapshot = (): LiveQuerySnapshot<Row> => this.initialSnapshot;

	private getState = (): LiveQueryState => {
		const { status, error } = this.snapshot;
		return status === "error"
			? Object.freeze({ status, error })
			: Object.freeze({ status, error: undefined });
	};

	private getSnapshot = (): LiveQuerySnapshot<Row> => this.snapshot;

	private awaitRows = (
		matches: (rows: readonly Row[]) => boolean,
		timeout?: number,
	): Promise<void> => {
		const subscription = this.subscription;
		return subscription
			? subscription.awaitRows(matches, timeout)
			: Promise.reject(new Error("Live query is not subscribed"));
	};

	private onUpdate = (listener: UpdateListener<Row>): (() => void) =>
		listen(this.updateListeners, listener);

	private onStateChange = (listener: StateListener): (() => void) =>
		listen(this.stateListeners, listener);

	private onChange = (listener: SnapshotListener<Row>): (() => void) =>
		listen(this.snapshotListeners, listener);

	private awaitTxId = (txid: string, timeout?: number): Promise<void> => {
		const subscription = this.subscription;
		return subscription
			? subscription.awaitTxId(txid, timeout)
			: Promise.reject(new Error("Live query is not subscribed"));
	};

	private renew = async (query: SealedLiveQuery<Row>): Promise<void> => {
		if (query.queryFingerprint !== this.query.queryFingerprint) {
			throw new Error("Live-query renewal must be for the same query");
		}
		const subscription = this.subscription;
		await subscription?.renew(query);
		if (this.subscription === subscription) this.query = query;
	};

	private open(): void {
		if (this.subscription) return;
		const subscription = this.client.subscribe(this.query, {
			initialData: this.initialSnapshot.data,
			sealer: {
				seal: () => {
					if (!this.refreshQuery)
						throw new Error("No query refresh callback");
					return this.refreshQuery();
				},
			},
		});
		this.subscription = subscription;
		this.snapshot = subscription.getSnapshot();
		this.hookSnapshot = this.snapshot;
		const unsubscribers = [
			subscription.onChange((snapshot) => this.update(snapshot)),
			subscription.onStateChange((state) =>
				notify(this.stateListeners, state),
			),
			subscription.onUpdate((update) =>
				notify(this.updateListeners, update),
			),
		];
		this.detachForwarders = () => {
			for (const unsubscribe of unsubscribers) unsubscribe();
		};
		if (this.refreshQuery) this.stopRenewing = subscription.autoRenew();
	}

	private close(): void {
		if (this.subscription) {
			this.query =
				QueryRefreshController.forSubscription(
					this.subscription,
				)?.currentQuery() ?? this.query;
		}
		this.stopRenewing?.();
		this.stopRenewing = undefined;
		this.detachForwarders?.();
		this.detachForwarders = undefined;
		this.subscription?.unsubscribe();
		this.subscription = undefined;
		this.snapshot = this.initialSnapshot;
		this.hookSnapshot = this.initialSnapshot;
	}

	private update(snapshot: LiveQuerySnapshot<Row>): void {
		this.snapshot = snapshot;
		const nextHookSnapshot = snapshot;
		if (nextHookSnapshot !== this.hookSnapshot) {
			this.hookSnapshot = nextHookSnapshot;
			notify(this.reactListeners);
		}
		notify(this.snapshotListeners, snapshot);
	}
}

function listen<Listener>(
	listeners: Set<Listener>,
	listener: Listener,
): () => void {
	listeners.add(listener);
	let active = true;
	return () => {
		if (!active) return;
		active = false;
		listeners.delete(listener);
	};
}

function notify<Arguments extends readonly unknown[]>(
	listeners: Set<(...args: Arguments) => void>,
	...args: Arguments
): void {
	for (const listener of [...listeners]) {
		try {
			listener(...args);
		} catch {
			// One application listener cannot interrupt React or stream delivery.
		}
	}
}
