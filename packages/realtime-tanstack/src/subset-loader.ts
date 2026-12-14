import type {
	NonEmptyArray,
	OnDemandLiveQuerySubscription,
	SealedSubset,
} from "@neon/realtime/client";
import {
	DeduplicatedLoadSubset,
	type LoadSubsetOptions,
	type SyncAppliedReceipt,
} from "@tanstack/db";

import { encodeSubsetDemand } from "./subset-demand/codec.js";
import type { SerializedSubsetDemand } from "./subset-demand/types.js";

export type SealSubsetFn<Row> = (options: {
	readonly demand: SerializedSubsetDemand;
	readonly signal: AbortSignal;
}) => Promise<NonEmptyArray<SealedSubset<Row>>>;

interface Attempt {
	readonly controller: AbortController;
	readonly receipts: Promise<void>[];
	dispose(): void;
}

/** Own the demand generation and finite reads of one collection sync run. */
export class SubsetLoader<Row> {
	private generation = new AbortController();
	private closed: Error | undefined;
	private retaining = false;
	private wireQueue: Promise<void> = Promise.resolve();
	private activeRead:
		| { readonly attempt: Attempt; subsetId?: string }
		| undefined;
	private readonly dedupe = new DeduplicatedLoadSubset({
		loadSubset: (options) => this.load(options),
	});

	constructor(
		private readonly options: {
			readonly subscription: Pick<
				OnDemandLiveQuerySubscription<Row>,
				"readSubset"
			>;
			readonly sealSubset: SealSubsetFn<Row>;
		},
	) {}

	get retainRows(): boolean {
		return this.retaining;
	}

	loadSubset = (options: LoadSubsetOptions): true | Promise<void> =>
		this.dedupe.loadSubset(options);

	/** Called synchronously when a source-tagged subset batch is committed. */
	acceptCommit(subsetId: string, receipt: SyncAppliedReceipt): void {
		const read = this.activeRead;
		if (
			!read ||
			(read.subsetId !== undefined && read.subsetId !== subsetId)
		) {
			throw new Error("Unexpected Realtime subset delivery");
		}
		read.subsetId = subsetId;
		if (receipt !== true) {
			// A receipt can fail before the read promise settles. Observe it now
			// while retaining the original rejection for this demand's completion.
			void receipt.catch(() => undefined);
			read.attempt.receipts.push(receipt);
		}
	}

	reset(): void {
		if (this.closed) return;
		this.generation.abort(aborted("Realtime subsets were reset"));
		this.generation = new AbortController();
		this.retaining = false;
		this.dedupe.reset();
	}

	close(error = aborted("Realtime collection was cleaned up")): void {
		if (this.closed) return;
		this.closed = error;
		this.generation.abort(error);
		this.retaining = false;
		this.dedupe.reset();
	}

	private async load(options: LoadSubsetOptions): Promise<void> {
		if (this.closed) throw this.closed;
		const attempt = createAttempt(this.generation.signal, options.signal);
		let failure: { error: unknown } | undefined;
		try {
			attempt.controller.signal.throwIfAborted();
			const demand = encodeSubsetDemand(options);
			this.retaining = true;
			const grants = await interruptible(
				this.options.sealSubset({
					demand,
					signal: attempt.controller.signal,
				}),
				attempt.controller.signal,
			);
			if (!Array.isArray(grants) || grants.length === 0) {
				throw new Error(
					"sealSubset must return a nonempty array of sealed subsets",
				);
			}
			const reads = grants.map((grant) =>
				this.read(grant, attempt).catch((error: unknown) => {
					attempt.controller.abort(error);
					throw error;
				}),
			);
			const results = await Promise.allSettled(reads);
			const rejected = results.find(
				(result) => result.status === "rejected",
			);
			if (rejected?.status === "rejected") throw rejected.reason;
			attempt.controller.signal.throwIfAborted();
		} catch (error) {
			failure = { error };
		} finally {
			// Accepted collection commits cannot be cancelled retroactively. Even
			// an aborted/failed load settles after its writes are queryable (or the
			// collection abandons their receipts during cleanup).
			const applied = await Promise.allSettled(attempt.receipts);
			const rejected = applied.find(
				(receipt) => receipt.status === "rejected",
			);
			if (rejected?.status === "rejected")
				failure ??= { error: rejected.reason };
			if (attempt.controller.signal.aborted) {
				failure ??= { error: attempt.controller.signal.reason };
			}
			attempt.dispose();
		}
		if (failure) throw failure.error;
	}

	private read(grant: SealedSubset<Row>, attempt: Attempt): Promise<void> {
		let started = false;
		const read = this.wireQueue.then(async () => {
			started = true;
			attempt.controller.signal.throwIfAborted();
			const active = { attempt } as {
				attempt: Attempt;
				subsetId?: string;
			};
			this.activeRead = active;
			try {
				const result = await this.options.subscription.readSubset(
					grant,
					{
						signal: attempt.controller.signal,
					},
				);
				if (
					active.subsetId !== undefined &&
					active.subsetId !== result.subsetId
				) {
					throw new Error(
						"Realtime subset completion does not match its delivery",
					);
				}
				attempt.controller.signal.throwIfAborted();
			} finally {
				if (this.activeRead === active) this.activeRead = undefined;
			}
		});
		// The raw SDK serializes finite reads too. Owning the same order here
		// associates delivered commits with their demand, including cancellation
		// during onUpdate, before readSubset can return its subsetId.
		this.wireQueue = read.catch(() => undefined);
		// A queued cancellation has no accepted writes to wait for. Keep its
		// underlying turn in the barrier so later reads cannot overtake it.
		return interruptible(read, attempt.controller.signal, () => !started);
	}
}

function createAttempt(...sources: (AbortSignal | undefined)[]): Attempt {
	const controller = new AbortController();
	const removers: (() => void)[] = [];
	for (const [index, source] of sources.entries()) {
		if (!source) continue;
		const abort = () =>
			controller.abort(
				index === 0
					? source.reason
					: aborted(
							"Realtime subset load was cancelled",
							source.reason,
						),
			);
		if (source.aborted) {
			abort();
			break;
		}
		source.addEventListener("abort", abort, { once: true });
		removers.push(() => source.removeEventListener("abort", abort));
	}
	return {
		controller,
		receipts: [],
		dispose: () => {
			for (const remove of removers) remove();
		},
	};
}

function interruptible<T>(
	promise: Promise<T>,
	signal: AbortSignal,
	canInterrupt: () => boolean = () => true,
): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const abort = () => {
			if (canInterrupt()) reject(signal.reason);
		};
		signal.addEventListener("abort", abort, { once: true });
		promise
			.then(resolve, reject)
			.finally(() => signal.removeEventListener("abort", abort));
		if (signal.aborted) abort();
	});
}

function aborted(message: string, cause?: unknown): Error {
	const error = new Error(message, { cause });
	return Object.assign(error, { name: "AbortError" });
}
