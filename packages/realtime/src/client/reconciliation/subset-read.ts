import { mergeMvccSnapshots, type ParsedMvccSnapshot } from "../mvcc.js";
import { ProtocolError } from "../protocol/codec.js";
import type { WireRow } from "../protocol/messages.js";

export interface SubsetReadCallbacks {
	/** Runs after the additive batch and establishing progress are delivered. */
	completed(): void;
	failed(error: unknown): void;
}

/** One finite read's original rows, retained separately from live replay. */
export class PendingSubsetRead {
	private callbacks?: SubsetReadCallbacks;
	private nextBatch?: number;
	private rows: WireRow[] = [];
	private readonly keys = new Set<string>();
	private proof?: ParsedMvccSnapshot;

	constructor(
		readonly liveId: string,
		readonly subsetId: string,
		readonly epoch: bigint,
		callbacks: SubsetReadCallbacks,
	) {
		this.callbacks = callbacks;
	}

	get active(): boolean {
		return this.callbacks !== undefined;
	}

	holdProgress(proof: ParsedMvccSnapshot): void {
		this.proof = this.proof ? mergeMvccSnapshots(this.proof, proof) : proof;
	}

	takeProgress(): ParsedMvccSnapshot | undefined {
		const proof = this.proof;
		this.proof = undefined;
		return proof;
	}

	start(): void {
		if (this.nextBatch !== undefined)
			throw new ProtocolError("duplicate subset start");
		this.nextBatch = 0;
	}

	append(index: number, rows: readonly WireRow[], columnCount: number): void {
		if (this.nextBatch === undefined || index !== this.nextBatch)
			throw new ProtocolError("invalid subset batch index");
		this.nextBatch += 1;
		// A retired read consumes its terminal response without retaining payloads.
		if (!this.active) return;
		for (const row of rows) {
			if (row.values.length !== columnCount)
				throw new ProtocolError(
					"subset row arity does not match columns",
				);
			if (this.keys.has(row.row_key))
				throw new ProtocolError("subset contains a duplicate row key");
			this.keys.add(row.row_key);
			this.rows.push(row);
		}
	}

	finish(batchCount: number): readonly WireRow[] {
		if (this.nextBatch === undefined || this.nextBatch !== batchCount)
			throw new ProtocolError("invalid subset end");
		const rows = Object.freeze(this.rows);
		this.rows = [];
		this.keys.clear();
		return rows;
	}

	/** Detach before callbacks can reenter, cancel or unsubscribe. */
	detach(): SubsetReadCallbacks | undefined {
		const callbacks = this.callbacks;
		this.callbacks = undefined;
		this.rows = [];
		this.keys.clear();
		this.proof = undefined;
		return callbacks;
	}
}
