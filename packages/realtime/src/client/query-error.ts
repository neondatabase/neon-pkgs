import type { LiveQueryError } from "./types.js";

interface PublicLiveQueryErrorOptions extends ErrorOptions {
	readonly sqlState?: string;
}

/** A query- or read-scoped failure, independent of transport ownership. */
export class PublicLiveQueryError extends Error implements LiveQueryError {
	readonly sqlState?: string;

	constructor(
		readonly code: string,
		readonly retryable: boolean,
		message = `Live query failed: ${code}`,
		options?: PublicLiveQueryErrorOptions,
	) {
		super(message, options);
		this.name = "LiveQueryError";
		this.sqlState = options?.sqlState;
	}
}
