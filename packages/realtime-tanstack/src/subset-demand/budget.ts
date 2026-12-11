/** Aggregate work bounds for one demand, shared across all its expressions. */
export class DemandBudget {
	private nodes = 0;
	private bytes = 0;

	consume(bytes = 64, depth = 0): void {
		this.nodes += 1;
		this.bytes += bytes;
		if (this.nodes > 20_000 || this.bytes > 1_048_576 || depth > 64) {
			throw new Error(
				"Subset demand exceeds the supported size or depth",
			);
		}
	}

	string(value: string): string {
		// Six bytes per UTF-16 unit also covers JSON escaping of control chars.
		this.consume(value.length * 6);
		return value;
	}

	list(value: readonly unknown[]): void {
		if (value.length > 20_000)
			throw new Error("Subset demand exceeds the supported list size");
		this.consume();
	}
}
