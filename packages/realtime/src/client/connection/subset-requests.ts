import type { ClientMessage } from "../protocol/messages.js";
import { PublicLiveQueryError } from "../query-error.js";
import type { BaselineSyncPublicationReconciler } from "../reconciliation/reconciler.js";
import type { SubsetReadCallbacks } from "../reconciliation/subset-read.js";

export interface ConnectionSealedSubset {
	readonly capability: string;
	readonly expiresAt: number;
}

type Registration = ReturnType<
	BaselineSyncPublicationReconciler["registerSubset"]
>;

interface SubsetRequestOwner {
	nextId(): string;
	liveId(): string | undefined;
	register(
		liveId: string,
		subsetId: string,
		callbacks: SubsetReadCallbacks,
	): Registration;
	send(message: ClientMessage): boolean;
	transportFailed(error: unknown): void;
}

interface Request {
	id?: string;
	readonly subset: ConnectionSealedSubset;
	readonly resolve: (id: string) => void;
	readonly reject: (error: unknown) => void;
	cleanup?: () => void;
	registration?: Registration;
	liveId?: string;
	settled: boolean;
}

/** One wire read per subscription; application requests can queue independently. */
export class SubsetRequests {
	private queued: Request[] = [];
	private current?: Request;
	private dispatching = false;

	constructor(private readonly owner: SubsetRequestOwner) {}

	read(
		subset: ConnectionSealedSubset,
		signal?: AbortSignal,
	): Promise<string> {
		if (signal?.aborted) return Promise.reject(signal.reason);
		return new Promise<string>((resolve, reject) => {
			const request: Request = {
				subset,
				resolve,
				reject,
				settled: false,
			};
			const abort = () => {
				if (request.settled) return;
				if (
					this.current === request &&
					request.registration &&
					request.id !== undefined
				) {
					try {
						request.registration.cancel(signal?.reason);
						if (
							this.current === request &&
							request.liveId &&
							this.owner.liveId() === request.liveId
						) {
							if (
								!this.owner.send({
									type: "cancel_subset",
									live_id: request.liveId,
									epoch: request.registration.epoch,
									subset_id: request.id,
								})
							)
								this.owner.transportFailed(
									new Error(
										"Subset cancellation transport closed",
									),
								);
						}
					} catch (error) {
						this.owner.transportFailed(error);
					}
				} else {
					this.queued = this.queued.filter(
						(pending) => pending !== request,
					);
					this.fail(request, signal?.reason);
				}
			};
			if (signal) {
				signal.addEventListener("abort", abort, { once: true });
				request.cleanup = () =>
					signal.removeEventListener("abort", abort);
			}
			this.queued.push(request);
			this.dispatch();
		});
	}

	dispatch(): void {
		if (this.dispatching) return;
		this.dispatching = true;
		try {
			while (!this.current) {
				const liveId = this.owner.liveId();
				if (!liveId) return;
				const request = this.queued.shift();
				if (!request) return;
				if (request.subset.expiresAt <= Date.now()) {
					this.fail(
						request,
						new PublicLiveQueryError(
							"authorization_expired",
							false,
							"Sealed subset has expired",
						),
					);
					continue;
				}
				// Queues are independent per parent; allocate only in wire order.
				const id = this.owner.nextId();
				request.id = id;
				this.current = request;
				request.liveId = liveId;
				try {
					request.registration = this.owner.register(liveId, id, {
						completed: () => {
							if (request.settled) return;
							request.settled = true;
							request.cleanup?.();
							request.resolve(id);
						},
						failed: (error) => this.fail(request, error),
					});
				} catch (error) {
					this.current = undefined;
					this.fail(request, error);
					continue;
				}
				try {
					if (
						!this.owner.send({
							type: "read_subset",
							live_id: liveId,
							epoch: request.registration.epoch,
							subset_id: id,
							authorization: request.subset.capability,
						})
					)
						this.owner.transportFailed(
							new Error("Subset transport closed"),
						);
				} catch (error) {
					this.owner.transportFailed(error);
				}
			}
		} finally {
			this.dispatching = false;
		}
	}

	/** Advance only after consuming the terminal frame, including cancelled reads. */
	terminal(subsetId: string, epoch: string): void {
		if (
			this.current?.id !== subsetId ||
			this.current.registration?.epoch !== epoch
		)
			return;
		this.current = undefined;
		this.dispatch();
	}

	invalidate(
		error: unknown = new PublicLiveQueryError(
			"invalidated",
			false,
			"Subset read invalidated",
		),
	): void {
		for (const request of this.queued) this.fail(request, error);
		this.queued = [];
		// The reconciler owns dispatched promises. A read already delivering may
		// still complete successfully after its listener closes the subscription.
		this.current?.cleanup?.();
		this.current = undefined;
	}

	private fail(request: Request, error: unknown): void {
		if (request.settled) return;
		request.settled = true;
		request.cleanup?.();
		request.reject(error);
	}
}
