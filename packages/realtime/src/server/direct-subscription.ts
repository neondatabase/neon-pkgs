import type { SealedLiveQuery } from "../client/sealed-query.js";
import type {
	AutoRenewingSubscription,
	LiveQuerySnapshot,
	LiveQueryState,
	MaterializedLiveQuerySubscription,
	RawLiveQuerySubscription,
	RawLiveQueryUpdate,
} from "../client/types.js";

export interface ManagedDirectSubscription<Subscription> {
	readonly subscription: Subscription;
	stopRefresh(): void;
}

/** Add automatic capability refresh to an existing low-level subscription. */
export function manageDirectSubscription<
	Row,
	Subscription extends RawLiveQuerySubscription<Row>,
>(
	subscription: AutoRenewingSubscription<Subscription>,
	removed: () => void,
): ManagedDirectSubscription<Subscription> {
	let stopped = false;
	let detachStateListener: () => void = () => undefined;
	const stopRenewing = subscription.autoRenew();

	const stopRefresh = () => {
		if (stopped) return;
		stopped = true;
		stopRenewing();
		detachStateListener();
		removed();
	};
	detachStateListener = subscription.onStateChange((state) => {
		if (state.status === "error") stopRefresh();
	});
	const base = {
		getState: () => subscription.getState(),
		getColumns: () => subscription.getColumns(),
		onUpdate: (listener: (update: RawLiveQueryUpdate<Row>) => void) =>
			subscription.onUpdate(listener),
		onStateChange: (listener: (state: LiveQueryState) => void) =>
			subscription.onStateChange(listener),
		awaitTxId: (txid: string, timeout?: number) =>
			subscription.awaitTxId(txid, timeout),
		renew: (query: SealedLiveQuery<Row>) => subscription.renew(query),
		unsubscribe: () => {
			stopRefresh();
			subscription.unsubscribe();
		},
	};
	const managed = isMaterialized(subscription)
		? {
				...base,
				getSnapshot: () => subscription.getSnapshot(),
				awaitRows: (
					matches: (rows: readonly Row[]) => boolean,
					timeout?: number,
				) => subscription.awaitRows(matches, timeout),
				onChange: (
					listener: (snapshot: LiveQuerySnapshot<Row>) => void,
				) => subscription.onChange(listener),
			}
		: base;

	return Object.freeze({
		subscription: Object.freeze(managed) as Subscription,
		stopRefresh,
	});
}

function isMaterialized<Row>(
	subscription: RawLiveQuerySubscription<Row>,
): subscription is MaterializedLiveQuerySubscription<Row> {
	return "getSnapshot" in subscription && "onChange" in subscription;
}
