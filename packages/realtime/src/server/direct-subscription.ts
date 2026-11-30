import { QueryRefreshController } from "../client/query-refresh.js";
import type { SealedLiveQuery } from "../client/sealed-query.js";
import type {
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
	subscription: Subscription,
	query: SealedLiveQuery<Row>,
	refreshQuery: () => Promise<SealedLiveQuery<Row>>,
	/** Forget a reused OIDC token after an envelope was rejected. */
	dropLogin: () => void,
	removed: () => void,
): ManagedDirectSubscription<Subscription> {
	let stopped = false;
	let detachStateListener: () => void = () => undefined;
	const waitingForReplacement = () =>
		subscription.getState().status === "stale";
	const refresh = new QueryRefreshController({
		query,
		// A subscription that started waiting for a replacement during this
		// refresh may have had its envelope rejected, and this one may carry
		// the same OIDC token. Seal again: the token was dropped meanwhile.
		refreshQuery: async () => {
			const replacing = waitingForReplacement();
			const replacement = await refreshQuery();
			if (replacing || !waitingForReplacement()) return replacement;
			return refreshQuery();
		},
		renewSubscription: (query) => subscription.renew(query),
		onRefreshExhausted: () => undefined,
		subscription,
	});

	const stopRefresh = () => {
		if (stopped) return;
		stopped = true;
		refresh.stop();
		detachStateListener();
		removed();
	};
	detachStateListener = subscription.onStateChange((state) => {
		// Drop the token at once, so no seal in the meantime reuses it.
		if (state.status === "stale") {
			dropLogin();
			return;
		}
		if (state.status !== "error") return;
		// After `renewal_failed` the client resubscribes with the renewal's
		// envelope, so a rejected token ends up here.
		if (
			state.error.code === "authorization_failed" ||
			state.error.code === "renewal_failed"
		) {
			dropLogin();
		}
		stopRefresh();
	});
	const base = {
		getState: () => subscription.getState(),
		onUpdate: (listener: (update: RawLiveQueryUpdate<Row>) => void) =>
			subscription.onUpdate(listener),
		onStateChange: (listener: (state: LiveQueryState) => void) =>
			subscription.onStateChange(listener),
		awaitTxId: (txid: string, timeout?: number) =>
			subscription.awaitTxId(txid, timeout),
		renew: (query: SealedLiveQuery<Row>) =>
			refresh.replaceSealedQuery(query),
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

	refresh.start();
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
