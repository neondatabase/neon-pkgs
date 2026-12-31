import type { ClockReading } from "./capability-lifetime.js";
import { ConnectionCoordinatorError } from "./connection/coordinator.js";
import { isPromiseLike } from "./diagnostics/dispatcher.js";
import type { SubscriptionEventSink } from "./diagnostics.js";
import type { ParsedMvccSnapshot } from "./mvcc.js";
import type { PostgreSQLParserRegistry } from "./postgres/parsers.js";
import {
	decodeRow,
	PostgresValueParserError,
	validateColumns,
} from "./postgres/value-decoder.js";
import type {
	MvccSnapshot,
	WireChange,
	WireColumn,
	WireRow,
} from "./protocol/messages.js";
import { PublicLiveQueryError } from "./query-error.js";
import { QueryRefreshController } from "./query-refresh.js";

export { PublicLiveQueryError } from "./query-error.js";

import { ProtocolError } from "./protocol/codec.js";
import { applyMaterializedChanges } from "./reconciliation/ordered-changes.js";
import type {
	ReconciledBatch,
	ReconciliationTarget,
} from "./reconciliation/reconciler.js";
import { waitForRows } from "./row-waiter.js";
import type { SealedLiveQuery } from "./sealed-query.js";
import { TransactionTracker } from "./transaction-tracker.js";
import type {
	LiveQueryChange,
	LiveQueryError,
	LiveQuerySnapshot,
	LiveQueryState,
	MaterializedLiveQuerySubscription,
	OnDemandLiveQueryChange,
	OnDemandLiveQueryUpdate,
	QuerySealer,
	RawLiveQueryRow,
	RawLiveQueryUpdate,
	SubsetReadResult,
} from "./types.js";

export interface SubscriptionOwner {
	/** `receivedAt`: see `ConnectionHandle.renew`. */
	renew<Row>(
		subscription: Subscription<Row>,
		query: SealedLiveQuery<Row>,
		receivedAt?: ClockReading,
	): Promise<void>;
	unsubscribe<Row>(subscription: Subscription<Row>): void;
	parserFailed<Row>(subscription: Subscription<Row>, cause: Error): void;
}

type PreparedBatch<Row> =
	| {
			readonly mode: "eager";
			readonly changes: readonly LiveQueryChange<Row>[];
	  }
	| {
			readonly mode: "on-demand";
			readonly changes: readonly OnDemandLiveQueryChange<Row>[];
			readonly subset?: SubsetReadResult<Row>;
	  };

export class Subscription<Row>
	implements MaterializedLiveQuerySubscription<Row>, ReconciliationTarget
{
	private state: LiveQueryState;
	private snapshot: LiveQuerySnapshot<Row>;
	private rows?: Map<string, Row>;
	private initialized: boolean;
	private columns?: readonly WireColumn[];
	private stagedReset?: {
		readonly rows: readonly RawLiveQueryRow<Row>[];
	};
	private readonly appliedBatches = new Map<
		readonly WireChange[],
		PreparedBatch<Row>
	>();
	private readonly completedSubsets = new Map<
		string,
		SubsetReadResult<Row>
	>();
	private onDemandContinuity = false;
	private readonly onDemandListeners = new Set<
		(update: OnDemandLiveQueryUpdate<Row>) => void
	>();
	private readonly updateListeners = new Set<
		(update: RawLiveQueryUpdate<Row>) => void
	>();
	private readonly stateListeners = new Set<
		(state: LiveQueryState) => void
	>();
	private readonly changeListeners = new Set<
		(snapshot: LiveQuerySnapshot<Row>) => void
	>();
	private readonly transactions = new TransactionTracker();
	private readonly queryRefresh: QueryRefreshController<Row>;
	private stopAutoRenew?: () => void;
	private refreshError?: LiveQueryError;
	private stateBeforeRefreshError?: LiveQueryState;
	private initialization?: Promise<void>;
	closed = false;

	constructor(
		private readonly owner: SubscriptionOwner,
		private query: SealedLiveQuery<Row> | undefined,
		readonly materialized: boolean,
		private readonly parsers: PostgreSQLParserRegistry,
		initialData: readonly Row[] | undefined,
		private readonly events: SubscriptionEventSink,
		private readonly sealer?: QuerySealer<Row>,
		readonly mode: "eager" | "on-demand" = "eager",
	) {
		if (mode === "on-demand" && (materialized || initialData !== undefined))
			throw new Error(
				"On-demand subscriptions do not support SDK materialization or initialData",
			);
		if (materialized) {
			this.rows = new Map(
				(initialData ?? []).map((row, index) => [
					`preloaded:${index}`,
					row,
				]),
			);
		}
		this.initialized = initialData !== undefined;
		this.state = connectingState;
		this.snapshot = this.makeSnapshot(
			this.rows && this.initialized
				? Object.freeze([...this.rows.values()])
				: undefined,
		);
		this.queryRefresh = new QueryRefreshController<Row>({
			query,
			refreshQuery: sealer?.seal,
			renewSubscription: (replacement) =>
				this.applyRenewal(
					replacement,
					this.queryRefresh.requestStartOf(replacement),
				),
			onRefreshExhausted: (cause) => {
				this.stateBeforeRefreshError = this.state;
				this.refreshError = new PublicLiveQueryError(
					"QUERY_REFRESH_FAILED",
					false,
					cause instanceof Error
						? cause.message
						: "Live query refresh failed",
					{ cause },
				);
				this.setLifecycle(
					Object.freeze({
						status: "error",
						error: this.refreshError,
					}),
				);
			},
			subscription: this,
		});
	}

	currentQuery(): SealedLiveQuery<Row> {
		return this.queryRefresh.currentQuery();
	}

	setInitialization(initialization: Promise<void>): void {
		this.initialization = initialization;
	}

	initializeQuery(query: SealedLiveQuery<Row>): void {
		this.query = query;
		this.queryRefresh.initializeQuery(query);
	}

	replaceSealedQuery(query: SealedLiveQuery<Row>): void {
		this.query = query;
	}

	renewalFailed(error: unknown): void {
		this.events.renewalFailed(error);
	}

	admit(columns: readonly WireColumn[]): void {
		validateColumns(columns);
		this.columns = Object.freeze(
			columns.map((column) => Object.freeze({ ...column })),
		);
		if (this.mode === "on-demand") this.onDemandContinuity = true;
	}

	getColumns = (): readonly Readonly<WireColumn>[] | undefined =>
		this.state.status === "error" || this.closed ? undefined : this.columns;

	getState = (): LiveQueryState => this.state;

	getSnapshot = (): LiveQuerySnapshot<Row> => this.snapshot;

	onUpdate = (
		listener: (update: RawLiveQueryUpdate<Row>) => void,
	): (() => void) => listen(this.updateListeners, listener);

	onDemandUpdate = (
		listener: (update: OnDemandLiveQueryUpdate<Row>) => void,
	): (() => void) => listen(this.onDemandListeners, listener);

	takeSubsetResult(subsetId: string): SubsetReadResult<Row> {
		const result = this.completedSubsets.get(subsetId);
		if (!result)
			throw new Error("Subset completed without an installed result");
		this.completedSubsets.delete(subsetId);
		return result;
	}

	onStateChange = (listener: (state: LiveQueryState) => void): (() => void) =>
		listen(this.stateListeners, listener);

	awaitTxId = (txid: string, timeout?: number): Promise<void> =>
		this.transactions.wait(txid, timeout);

	awaitRows = (
		matches: (rows: readonly Row[]) => boolean,
		timeout?: number,
	): Promise<void> => {
		if (!this.materialized) {
			return Promise.reject(
				new Error("Raw live-query subscriptions do not expose rows"),
			);
		}
		return waitForRows(this, matches, timeout);
	};

	onChange = (
		listener: (snapshot: LiveQuerySnapshot<Row>) => void,
	): (() => void) => {
		if (!this.materialized) {
			throw new Error(
				"Raw live-query subscriptions do not expose snapshots",
			);
		}
		return listen(this.changeListeners, listener);
	};

	renew = (query: SealedLiveQuery<Row>): Promise<void> =>
		this.initialization
			? this.initialization.then(() =>
					this.queryRefresh.replaceSealedQuery(query),
				)
			: this.queryRefresh.replaceSealedQuery(query);

	autoRenew = (): (() => void) => {
		if (this.closed) throw new Error("Live-query subscription is closed");
		if (!this.sealer?.seal)
			throw new Error("Automatic renewal requires sealer.seal");
		if (this.stopAutoRenew) return this.stopAutoRenew;
		const stop = () => {
			if (this.stopAutoRenew !== stop) return;
			this.stopAutoRenew = undefined;
			this.queryRefresh.pause();
		};
		this.stopAutoRenew = stop;
		this.queryRefresh.start();
		return stop;
	};

	private applyRenewal = (
		query: SealedLiveQuery<Row>,
		receivedAt?: ClockReading,
	): Promise<void> => {
		if (this.closed) {
			return Promise.reject(
				new Error("Live-query subscription is closed"),
			);
		}
		if (query.queryFingerprint !== this.query?.queryFingerprint) {
			return Promise.reject(
				new Error("Live-query renewal must be for the same query"),
			);
		}
		const precedingState =
			this.state.status === "error" || this.state.status === "stale"
				? this.state
				: undefined;
		if (precedingState && !this.refreshError)
			this.setLifecycle(connectingState);
		const refreshError = this.refreshError;
		return this.owner
			.renew(this, query, receivedAt)
			.then(() => {
				if (
					refreshError &&
					this.refreshError === refreshError &&
					!this.closed
				) {
					this.refreshError = undefined;
					const state =
						this.stateBeforeRefreshError ?? connectingState;
					this.stateBeforeRefreshError = undefined;
					this.setLifecycle(state);
				}
			})
			.catch((error: unknown) => {
				if (
					precedingState &&
					this.state.status !== "error" &&
					!(
						error instanceof ConnectionCoordinatorError &&
						error.code === "renewal_superseded"
					)
				) {
					this.setLifecycle(precedingState);
				}
				throw error;
			});
	};

	unsubscribe = (): void => {
		if (this.closed) return;
		this.owner.unsubscribe(this);
	};

	baselineSyncStarted(): void {
		if (this.closed) return;
		this.events.baselineSyncStarted();
	}

	prepare(
		wireRows: readonly WireRow[] | undefined,
		batches: readonly ReconciledBatch[],
	): () => void {
		if (this.closed) return () => {};
		if (this.mode === "on-demand" && wireRows !== undefined)
			throw new ProtocolError(
				"on-demand subscriptions cannot replace rows",
			);
		const reset =
			wireRows === undefined ? undefined : this.decodeReset(wireRows);
		const decodedBatches = new Map<
			readonly WireChange[],
			PreparedBatch<Row>
		>();
		let hasMoves = false;
		for (const batch of batches) {
			decodedBatches.set(
				batch.changes,
				this.decodeBatch(batch, () => {
					hasMoves = true;
				}),
			);
		}
		const incrementalContents = reset === undefined && !hasMoves;
		let candidate = this.rows
			? reset
				? new Map(reset.map(({ rowId, row }) => [rowId, row]))
				: incrementalContents
					? this.rows
					: new Map(this.rows)
			: undefined;
		if (candidate && !incrementalContents) {
			for (const prepared of decodedBatches.values())
				candidate = applyMaterializedChanges(
					candidate,
					prepared.changes,
				);
		}
		let data =
			candidate &&
			!incrementalContents &&
			(reset !== undefined || this.initialized)
				? Object.freeze([...candidate.values()])
				: undefined;
		// Decode and validate moves before any target installs. Content-only live
		// updates can then mutate the existing Map without cloning the full window.
		// Resets and their complete replay backlog always use a private candidate.
		return () => {
			if (this.closed) return;
			if (candidate && incrementalContents) {
				for (const prepared of decodedBatches.values())
					applyMaterializedChanges(candidate, prepared.changes);
				data = this.initialized
					? Object.freeze([...candidate.values()])
					: undefined;
			}
			this.rows = candidate;
			this.stagedReset = reset ? { rows: reset } : undefined;
			for (const [changes, decoded] of decodedBatches)
				this.appliedBatches.set(changes, decoded);
			if (reset) this.initialized = true;
			this.snapshot = this.makeSnapshot(data);
		};
	}

	decodeFailed(error: unknown): void {
		if (!(error instanceof PostgresValueParserError)) throw error;
		this.appliedBatches.clear();
		this.stagedReset = undefined;
		this.owner.parserFailed(this, error);
	}

	publishReset(_wireRows: readonly WireRow[], mvcc: MvccSnapshot): void {
		if (this.closed) return;
		const staged = this.stagedReset;
		if (!staged) throw new Error("Realtime published an uninstalled reset");
		this.stagedReset = undefined;
		this.transactions.applySnapshot(mvcc);
		this.notify(
			this.updateListeners,
			Object.freeze({ type: "rows", rows: staged.rows }),
		);
	}

	publishBatch(batch: ReconciledBatch): void {
		if (this.closed) return;
		const prepared =
			this.appliedBatches.get(batch.changes) ??
			(batch.changes.length === 0 && !batch.subset
				? this.decodeBatch(batch, () => {})
				: undefined);
		if (!prepared) throw new Error("Realtime published an unapplied batch");
		this.appliedBatches.delete(batch.changes);
		if (prepared.mode === "on-demand") {
			const summary = prepared.subset;
			if (summary) this.completedSubsets.set(summary.subsetId, summary);
			const info = summary
				? Object.freeze({
						source: "subset" as const,
						subsetId: summary.subsetId,
						txids: batch.txids,
					})
				: Object.freeze({
						source: "stream" as const,
						txids: batch.txids,
					});
			this.notify(
				this.onDemandListeners,
				Object.freeze({
					type: "changes",
					changes: prepared.changes,
					batch: info,
				}),
			);
		} else {
			this.notify(
				this.updateListeners,
				Object.freeze({
					type: "changes",
					changes: prepared.changes,
					batch: Object.freeze({ txids: batch.txids }),
				}),
			);
		}
		if (this.materialized && this.state.status === "live") {
			this.notify(this.changeListeners, this.snapshot);
		}
		for (const txid of batch.txids) this.transactions.seen(txid);
	}

	applyProgress(mvcc: ParsedMvccSnapshot): void {
		this.transactions.applyProgress(mvcc);
	}

	caughtUp(): void {
		if (this.closed) return;
		const becameLive = this.state.status !== "live";
		this.setLifecycle(
			Object.freeze({ status: "live", error: undefined }),
			false,
			becameLive ? () => this.events.live() : undefined,
		);
		if (this.materialized) this.notify(this.changeListeners, this.snapshot);
	}

	baselineSyncCompleted(batchCount: number): void {
		if (this.closed) return;
		this.events.baselineSyncCompleted(batchCount);
	}

	resetRequired(): void {
		if (this.closed) return;
		this.events.resetRequired();
		if (this.mode === "on-demand")
			this.notify(
				this.onDemandListeners,
				Object.freeze({ type: "reset" }),
			);
	}

	connecting(): void {
		this.resetSynchronization();
		this.setLifecycle(connectingState);
	}

	queryUnavailable(): void {
		this.resetSynchronization();
		this.setLifecycle(staleState);
	}

	fail(error: ConnectionCoordinatorError): void {
		this.columns = undefined;
		this.stopAutoRenew?.();
		this.queryRefresh.stop();
		this.refreshError = undefined;
		this.stateBeforeRefreshError = undefined;
		const publicError = new PublicLiveQueryError(
			error.code,
			error.retryable,
			error.message,
			{ cause: error.cause, sqlState: error.sqlState },
		);
		this.transactions.close(publicError);
		this.setLifecycle(
			Object.freeze({
				status: "error",
				error: publicError,
			}),
		);
	}

	markClosed(): void {
		if (this.closed) return;
		this.closed = true;
		this.columns = undefined;
		this.stopAutoRenew?.();
		this.queryRefresh.stop();
		this.transactions.close();
		this.setLifecycle(
			Object.freeze({ status: "closed", error: undefined }),
		);
	}

	private decodeBatch(
		batch: ReconciledBatch,
		onMove: () => void,
	): PreparedBatch<Row> {
		if (this.mode === "on-demand") {
			const changes = Object.freeze(
				batch.changes.map((change) => {
					if (change.op === "move")
						throw new ProtocolError(
							"on-demand subscriptions cannot receive moves",
						);
					return this.decodeContent(change);
				}),
			);
			let subset: SubsetReadResult<Row> | undefined;
			if (batch.subset) {
				const { subsetId, rowCount } = batch.subset;
				const last = rowCount === 0 ? undefined : changes[rowCount - 1];
				if (rowCount > 0 && last?.type !== "upsert")
					throw new Error(
						"Subset original rows are missing from their additive batch",
					);
				subset = Object.freeze({
					subsetId,
					snapshot: Object.freeze({
						rowCount,
						lastRow: last?.type === "upsert" ? last.row : null,
					}),
				});
			}
			return Object.freeze({ mode: "on-demand", changes, subset });
		}
		const changes = Object.freeze(
			batch.changes.map((change): LiveQueryChange<Row> => {
				if (change.op === "move") {
					onMove();
					return Object.freeze({
						type: "move",
						rowId: change.row_key,
						afterRowId: change.after_row_key,
					});
				}
				return this.decodeContent(change);
			}),
		);
		return Object.freeze({ mode: "eager", changes });
	}

	private decodeContent(
		change: Exclude<WireChange, { readonly op: "move" }>,
	): OnDemandLiveQueryChange<Row> {
		if (change.op === "remove")
			return Object.freeze({ type: "remove", rowId: change.row_key });
		return Object.freeze({
			type: "upsert",
			rowId: change.row_key,
			row: decodeRow<Row>(
				change.values,
				this.requireColumns(),
				this.requireParsers(),
			),
		});
	}

	private decodeReset(
		wireRows: readonly WireRow[],
	): readonly RawLiveQueryRow<Row>[] {
		const columns = this.requireColumns();
		const rowIds = new Set<string>();
		return Object.freeze(
			wireRows.map((wireRow) => {
				if (rowIds.has(wireRow.row_key)) {
					throw new Error("Duplicate Realtime row ID");
				}
				rowIds.add(wireRow.row_key);
				return Object.freeze({
					rowId: wireRow.row_key,
					row: decodeRow<Row>(
						wireRow.values,
						columns,
						this.requireParsers(),
					),
				});
			}),
		);
	}

	private requireColumns(): readonly WireColumn[] {
		if (!this.columns)
			throw new Error("Live-query subscription is not admitted");
		return this.columns;
	}

	private requireParsers(): PostgreSQLParserRegistry {
		return this.parsers;
	}

	private resetSynchronization(): void {
		this.columns = undefined;
		this.appliedBatches.clear();
		this.stagedReset = undefined;
		if (this.onDemandContinuity) {
			this.onDemandContinuity = false;
			this.notify(
				this.onDemandListeners,
				Object.freeze({ type: "reset" }),
			);
		}
	}

	private setLifecycle(
		state: LiveQueryState,
		publishChange = true,
		beforeListeners?: () => void,
	): void {
		if (this.closed && state.status !== "closed") return;
		if (
			this.refreshError &&
			state.status !== "closed" &&
			state.status !== "error"
		) {
			this.stateBeforeRefreshError = state;
			return;
		}
		if (sameState(this.state, state)) return;
		const previousStatus = this.state.status;
		this.state = state;
		this.snapshot = this.makeSnapshot();
		this.events.stateChanged(previousStatus, state.status);
		beforeListeners?.();
		this.notify(this.stateListeners, this.state);
		if (publishChange && this.materialized) {
			this.notify(this.changeListeners, this.snapshot);
		}
	}

	private notify<Arguments extends readonly unknown[]>(
		listeners: Set<(...args: Arguments) => void>,
		...args: Arguments
	): void {
		for (const listener of [...listeners]) {
			try {
				const result: unknown = listener(...args);
				if (isPromiseLike(result)) {
					void Promise.resolve(result).catch((error: unknown) =>
						this.events.listenerFailed(error),
					);
				}
			} catch (error) {
				this.events.listenerFailed(error);
			}
		}
	}

	private makeSnapshot(data = this.snapshot?.data): LiveQuerySnapshot<Row> {
		return Object.freeze({ ...this.state, data });
	}
}

const connectingState: LiveQueryState = Object.freeze({
	status: "connecting",
	error: undefined,
});

const staleState: LiveQueryState = Object.freeze({
	status: "stale",
	error: undefined,
});

function sameState(left: LiveQueryState, right: LiveQueryState): boolean {
	return left.status === right.status && left.error === right.error;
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
