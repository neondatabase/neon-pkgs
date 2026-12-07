import {
	registerSubscriptionEvents,
	subscriptionEventsFor,
} from "../diagnostics.js";
import {
	createParserRegistry,
	type PostgreSQLParserRegistry,
} from "../postgres/parsers.js";
import { PublicLiveQueryError } from "../query-error.js";
import { QueryRefreshController } from "../query-refresh.js";
import type { SealedLiveQuery } from "../sealed-query.js";
import type {
	LiveQueryError,
	LiveQueryState,
	OnDemandLiveQuerySubscription,
	OnDemandLiveQueryUpdate,
} from "../types.js";
import { bindPaginationOrdering } from "./ordering.js";
import type {
	PaginatedLiveQueryOptions,
	PaginatedLiveQuerySnapshot,
	PaginatedLiveQuerySubscription,
	PaginationOrdering,
} from "./types.js";

type Changes<Row> = Extract<OnDemandLiveQueryUpdate<Row>, { type: "changes" }>;
type Raw<Row> = OnDemandLiveQuerySubscription<Row> & {
	readonly autoRenew?: () => () => void;
};
interface Load<Row> {
	readonly generation: number;
	readonly controller: AbortController;
	readonly buffered: Changes<Row>[];
	readonly commit: Promise<void>;
	readonly committed: () => void;
	holding: boolean;
	promise: Promise<void>;
}

export function validatePaginationOptions<Row, Demand>(
	options: PaginatedLiveQueryOptions<Row, Demand>,
): void {
	if (!Number.isSafeInteger(options?.pageSize) || options.pageSize <= 0)
		throw new Error("Pagination pageSize must be a positive safe integer");
	if (
		typeof options.ordering?.compare !== "function" ||
		typeof options.ordering?.createDemand !== "function" ||
		typeof options.sealer?.sealSubset !== "function"
	)
		throw new Error(
			"Pagination requires compare, createDemand and sealSubset",
		);
}

/** Owns one raw subscription; rows and continuation state live only in this layer. */
export class PaginatedSubscription<Row, Demand>
	implements PaginatedLiveQuerySubscription<Row>
{
	private readonly events;
	private readonly listeners = new Set<
		(snapshot: PaginatedLiveQuerySnapshot<Row>) => void
	>();
	private readonly stateListeners = new Set<
		(state: LiveQueryState) => void
	>();
	private readonly cleanup: (() => void)[];
	private rows = new Map<string, Row>();
	private data: readonly Row[] = Object.freeze([]);
	private boundary: Row | null = null;
	private loaded = false;
	private exhausted: boolean | undefined;
	private nextPageError: unknown;
	private generation = 0;
	private stateVersion = 0;
	private pending?: Load<Row>;
	private closed = false;
	private failure?: LiveQueryError;
	private snapshot: PaginatedLiveQuerySnapshot<Row>;
	private ordering?: PaginationOrdering<Row, Demand>;

	constructor(
		private readonly raw: Raw<Row>,
		private readonly options: PaginatedLiveQueryOptions<Row, Demand>,
		private readonly parsers: PostgreSQLParserRegistry = createParserRegistry(
			undefined,
		),
	) {
		this.events = subscriptionEventsFor(raw);
		registerSubscriptionEvents(this, this.events);
		QueryRefreshController.forSubscription<Row>(raw)?.setSubscription(this);
		this.snapshot = this.currentSnapshot();
		this.cleanup = [
			raw.onUpdate((update) => this.update(update)),
			raw.onStateChange((state) => {
				if (state.status === "closed" || state.status === "error") {
					this.invalidate(
						state.error ??
							new Error("Paginated subscription is closed"),
						state.status === "error",
					);
					if (state.status === "closed" && !this.failure)
						this.closed = true;
				}
				this.publish();
				if (this.closed) this.disposeListeners();
			}),
		];
	}

	getState = (): LiveQueryState => {
		if (this.closed) return { status: "closed", error: undefined };
		return this.failure
			? { status: "error", error: this.failure }
			: this.raw.getState();
	};

	getColumns = () => this.raw.getColumns();

	getSnapshot = (): PaginatedLiveQuerySnapshot<Row> => this.snapshot;

	onChange = (
		listener: (snapshot: PaginatedLiveQuerySnapshot<Row>) => void,
	): (() => void) => {
		if (this.closed) return () => {};
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	};

	onStateChange = (
		listener: (state: LiveQueryState) => void,
	): (() => void) => {
		if (this.closed) return () => {};
		this.stateListeners.add(listener);
		return () => this.stateListeners.delete(listener);
	};

	renew = (query: SealedLiveQuery<Row>): Promise<void> =>
		this.failure ? Promise.reject(this.failure) : this.raw.renew(query);

	autoRenew = (): (() => void) => {
		if (!this.raw.autoRenew)
			throw new Error(
				"Automatic renewal requires a parent-sealing callback",
			);
		return this.raw.autoRenew();
	};

	awaitTxId = async (txid: string, timeout?: number): Promise<void> => {
		const generation = this.generation;
		const started = Date.now();
		await this.raw.awaitTxId(txid, timeout);
		// Confirmation may come from MVCC progress rather than a batch's txids.
		// Gate every confirmation on rows this wrapper is still holding.
		const receipt = this.pending?.holding ? this.pending.commit : undefined;
		if (receipt) {
			if (timeout === undefined) await receipt;
			else {
				const remaining = Math.max(0, timeout - (Date.now() - started));
				let timer: ReturnType<typeof setTimeout> | undefined;
				try {
					await Promise.race([
						receipt,
						new Promise<never>((_, reject) => {
							timer = setTimeout(
								() =>
									reject(
										new Error(
											"Timed out awaiting transaction",
										),
									),
								remaining,
							);
						}),
					]);
				} finally {
					clearTimeout(timer);
				}
			}
		}
		if (generation !== this.generation)
			throw new Error("Paginated subscription was invalidated");
	};

	unsubscribe = (): void => {
		if (this.closed) return;
		this.closed = true;
		this.invalidate(new Error("Paginated subscription is closed"));
		this.raw.unsubscribe();
		this.publish();
		this.disposeListeners();
	};

	loadNextPage = (): Promise<void> => {
		if (this.pending) return this.pending.promise;
		const state = this.getState();
		if (state.status === "closed" || state.status === "error")
			return Promise.reject(
				state.error ?? new Error("Subscription is closed"),
			);
		if (this.exhausted) return Promise.resolve();
		let committed!: () => void;
		const commit = new Promise<void>((resolve) => {
			committed = resolve;
		});
		const load: Load<Row> = {
			generation: this.generation,
			controller: new AbortController(),
			buffered: [],
			commit,
			committed,
			holding: false,
			// Assigned before any callback or asynchronous work can run.
			promise: Promise.resolve(),
		};
		this.pending = load;
		this.nextPageError = undefined;
		load.promise = Promise.resolve().then(() => this.load(load));
		this.publish();
		return load.promise;
	};

	private async load(load: Load<Row>): Promise<void> {
		try {
			this.requireCurrent(load);
			const columns = await this.waitForColumns(load.controller.signal);
			this.requireCurrent(load);
			this.ordering = bindPaginationOrdering(
				this.options.ordering,
				columns,
				this.parsers,
			);
			const demand = this.ordering.createDemand({
				after: this.boundary,
				limit: this.options.pageSize,
			});
			const grants = await abortable(
				this.options.sealer.sealSubset({
					demand,
					signal: load.controller.signal,
				}),
				load.controller.signal,
			);
			this.requireCurrent(load);
			if (!Array.isArray(grants) || grants.length === 0)
				throw new Error(
					"Pagination sealing must return a nonempty array",
				);
			let count = 0;
			let boundary = this.boundary;
			for (const grant of grants) {
				const { snapshot } = await this.raw.readSubset(grant, {
					signal: load.controller.signal,
				});
				this.requireCurrent(load);
				count += snapshot.rowCount;
				if (
					snapshot.lastRow !== null &&
					(boundary === null ||
						this.compare(snapshot.lastRow, boundary) > 0)
				)
					boundary = snapshot.lastRow;
			}
			const exhausted = count < this.options.pageSize;
			const candidate = this.apply(
				load.buffered,
				true,
				boundary,
				exhausted,
			);
			this.install(candidate);
			this.boundary = boundary;
			this.loaded = true;
			this.exhausted = exhausted;
			this.pending = undefined;
			this.publish();
		} catch (error) {
			if (this.pending === load && load.generation === this.generation) {
				try {
					// Preserve live updates to the previous range when a later
					// read fails, while discarding the incomplete new page.
					this.install(
						this.apply(
							load.buffered,
							this.loaded,
							this.boundary,
							this.exhausted === true,
						),
					);
					this.nextPageError = error;
					this.pending = undefined;
					this.publish();
				} catch (comparisonError) {
					this.fail(comparisonError);
				}
			}
			throw error;
		} finally {
			load.committed();
		}
	}

	private update(update: OnDemandLiveQueryUpdate<Row>): void {
		if (this.closed || this.failure) return;
		if (update.type === "reset") {
			this.invalidate(new Error("Paginated subscription was reset"));
			this.ordering = undefined;
			this.rows = new Map();
			this.data = Object.freeze([]);
			this.boundary = null;
			this.loaded = false;
			this.exhausted = undefined;
			this.nextPageError = undefined;
			this.publish();
			return;
		}
		const load = this.pending;
		if (load && (load.holding || update.batch.source === "subset")) {
			load.holding = true;
			load.buffered.push(update);
			return;
		}
		try {
			this.install(
				this.apply(
					[update],
					this.loaded,
					this.boundary,
					this.exhausted === true,
				),
			);
			this.publish();
		} catch (error) {
			this.fail(error);
		}
	}

	private apply(
		updates: readonly Changes<Row>[],
		loaded: boolean,
		boundary: Row | null,
		exhausted: boolean,
	): Map<string, Row> {
		let candidate = this.rows;
		const writable = () => {
			if (candidate === this.rows) candidate = new Map(this.rows);
			return candidate;
		};
		// Most parent changes may concern unloaded rows. Retain the original
		// map until a change actually affects membership or a loaded value.
		for (const update of updates) {
			for (const change of update.changes) {
				const inside =
					change.type === "upsert" &&
					loaded &&
					(exhausted ||
						(boundary !== null &&
							this.compare(change.row, boundary) <= 0));
				if (inside && change.type === "upsert") {
					if (candidate.get(change.rowId) !== change.row)
						writable().set(change.rowId, change.row);
				} else if (candidate.has(change.rowId))
					writable().delete(change.rowId);
			}
		}
		return candidate;
	}

	private install(candidate: Map<string, Row>): void {
		if (
			candidate === this.rows ||
			(candidate.size === this.rows.size &&
				[...candidate].every(([id, row]) => this.rows.get(id) === row))
		)
			return;
		const data = [...candidate.values()].sort((a, b) => this.compare(a, b));
		this.rows = candidate;
		this.data = Object.freeze(data);
	}

	private compare(a: Row, b: Row): number {
		const result = (this.ordering ?? this.options.ordering).compare(a, b);
		if (typeof result !== "number" || Number.isNaN(result))
			throw new Error("Pagination compare must return an ordered number");
		return result;
	}

	private waitForColumns(
		signal: AbortSignal,
	): Promise<NonNullable<ReturnType<Raw<Row>["getColumns"]>>> {
		const columns = this.raw.getColumns();
		if (columns) return Promise.resolve(columns);
		if (signal.aborted) return Promise.reject(signal.reason);
		return new Promise((resolve, reject) => {
			let detach = () => {};
			const cleanup = () => {
				detach();
				signal.removeEventListener("abort", abort);
			};
			const abort = () => {
				cleanup();
				reject(signal.reason);
			};
			const check = () => {
				const state = this.raw.getState();
				const next = this.raw.getColumns();
				if (signal.aborted) {
					abort();
					return;
				}
				if (state.status === "closed" || state.status === "error") {
					cleanup();
					reject(
						state.error ??
							new Error("Subscription closed before admission"),
					);
				} else if (next) {
					cleanup();
					resolve(next);
				}
			};
			detach = this.raw.onStateChange(check);
			signal.addEventListener("abort", abort, { once: true });
			check();
		});
	}

	private requireCurrent(load: Load<Row>): void {
		if (this.pending !== load || load.generation !== this.generation)
			throw (
				load.controller.signal.reason ??
				new Error("Page load was invalidated")
			);
		load.controller.signal.throwIfAborted();
	}

	private invalidate(reason: unknown, preservePreviousRange = false): void {
		this.generation += 1;
		const load = this.pending;
		this.pending = undefined;
		try {
			if (preservePreviousRange && load)
				this.install(
					this.apply(
						load.buffered,
						this.loaded,
						this.boundary,
						this.exhausted === true,
					),
				);
		} catch (error) {
			this.fail(error);
		} finally {
			// Cancellation may synchronously release newer raw stream changes.
			// Apply changes already delivered to this wrapper before that release.
			load?.controller.abort(reason);
			load?.committed();
		}
	}

	private fail(cause: unknown): void {
		this.failure = new PublicLiveQueryError(
			"pagination_ordering_failed",
			false,
			"Pagination ordering failed",
			{ cause },
		);
		this.events.failed(this.failure);
		this.invalidate(this.failure);
		this.raw.unsubscribe();
		this.publish();
	}

	private currentSnapshot(): PaginatedLiveQuerySnapshot<Row> {
		return Object.freeze({
			...this.getState(),
			data: this.data,
			isLoadingNextPage: this.pending !== undefined,
			hasNextPage:
				this.exhausted === undefined ? undefined : !this.exhausted,
			nextPageError: this.nextPageError,
		});
	}

	private publish(): void {
		const previous = this.snapshot;
		const next = this.currentSnapshot();
		if (
			previous.status === next.status &&
			previous.error === next.error &&
			previous.data === next.data &&
			previous.isLoadingNextPage === next.isLoadingNextPage &&
			previous.hasNextPage === next.hasNextPage &&
			previous.nextPageError === next.nextPageError
		)
			return;
		this.snapshot = next;
		const stateChanged =
			previous.status !== next.status || previous.error !== next.error;
		if (stateChanged) {
			const stateVersion = ++this.stateVersion;
			for (const listener of [...this.stateListeners]) {
				// Loading or data changes preserve this lifecycle notification.
				if (this.stateVersion !== stateVersion) return;
				this.notify(() => listener(this.snapshot));
			}
		}
		for (const listener of [...this.listeners]) {
			// A listener may synchronously publish a newer snapshot.
			if (this.snapshot !== next) return;
			this.notify(() => listener(next));
		}
	}

	private notify(callback: () => void): void {
		try {
			callback();
		} catch (error) {
			this.events.listenerFailed(error);
		}
	}

	private disposeListeners(): void {
		for (const cleanup of this.cleanup) cleanup();
		this.listeners.clear();
		this.stateListeners.clear();
	}
}

/** Transport callbacks may ignore cancellation; their late results remain inert. */
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
	if (signal.aborted) return Promise.reject(signal.reason);
	return new Promise<T>((resolve, reject) => {
		const abort = () => reject(signal.reason);
		signal.addEventListener("abort", abort, { once: true });
		promise.then(resolve, reject).finally(() => {
			signal.removeEventListener("abort", abort);
		});
	});
}
