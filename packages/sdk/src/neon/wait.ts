import type { Client } from "../client/client/index.js";
import { getProjectOperation } from "../client/sdk.gen.js";
import type { Operation, OperationStatus } from "../client/types.gen.js";
import {
	createDeadline,
	type Deadline,
	delay,
	runBounded,
} from "./deadline.js";
import {
	NeonAbortError,
	NeonOperationError,
	NeonWaitTimeoutError,
	toNeonError,
} from "./errors.js";
import { err, type NeonResult, ok } from "./result.js";
import { withRetries } from "./retry.js";

const SUCCESS: ReadonlySet<OperationStatus> = new Set(["finished", "skipped"]);
const FAILURE: ReadonlySet<OperationStatus> = new Set([
	"failed",
	"error",
	"cancelled",
]);

export interface WaitBudget {
	/** How often to poll each pending operation. Default 1000ms. */
	pollIntervalMs?: number;
	/** Overall deadline before giving up. Default 300000ms (5 min). */
	timeoutMs?: number;
}

export interface WaitForOptions extends WaitBudget {
	signal?: AbortSignal;
}

/**
 * Why waiting stopped, with a message about readiness rather than about a request.
 * Returns `undefined` while the wait may continue.
 */
function readinessEnded(
	deadline: Deadline,
	timeoutMs: number,
	outstanding: readonly Operation[],
): NeonAbortError | NeonWaitTimeoutError | undefined {
	const source = deadline.source();
	if (source === "caller") {
		return new NeonAbortError(
			"Waiting for operations was aborted by its signal.",
		);
	}
	if (source === "timeout") {
		const targets = [...new Set(outstanding.map(operationTarget))].join(
			"; ",
		);
		const running = outstanding
			.map((op) => `${op.id} (${op.action})`)
			.join(", ");
		return new NeonWaitTimeoutError(
			`Timed out after ${timeoutMs}ms waiting for ${outstanding.length} operation(s) on ${targets} to finish: ${running}. ` +
				"Neon accepted the request and these operations are still running, so the change is not complete yet. Wait for them to finish, then check the current state of these resources before retrying.",
			{ timeoutMs, operations: outstanding },
		);
	}
	return undefined;
}

/**
 * Poll the given operations until each reaches a terminal `finished`/`skipped` state.
 * Returns an error result carrying {@link NeonOperationError} if any operation ends in
 * `failed`/`error`/`cancelled`, {@link NeonWaitTimeoutError} if the deadline is exceeded, or
 * {@link NeonAbortError} if the caller's signal fired.
 *
 * `timeoutMs` is a real deadline rather than a check between polls. Each poll runs under
 * it, so a request that hangs cannot outlast the budget, and the budget is re-examined
 * after every operation rather than once per round — a round polls each pending operation
 * in turn, so checking only at the top let a long round overrun the timeout arbitrarily.
 * Each poll is retried under `retries` within that same deadline.
 *
 * Composable: usable directly with operations obtained from the raw layer.
 */
export async function waitForOperations(
	client: Client,
	operations: readonly Operation[],
	retries: number,
	options: WaitForOptions = {},
): Promise<NeonResult<void>> {
	const pollIntervalMs = options.pollIntervalMs ?? 1000;
	const timeoutMs = options.timeoutMs ?? 300_000;
	const deadline = createDeadline(timeoutMs, options.signal);

	try {
		// Track only operations that aren't already in a terminal state.
		let pending = operations.filter((op) => !SUCCESS.has(op.status));

		for (const op of pending) {
			if (FAILURE.has(op.status)) return err(operationFailed(op));
		}
		pending = pending.filter((op) => !FAILURE.has(op.status));

		while (pending.length > 0) {
			const ended = readinessEnded(deadline, timeoutMs, pending);
			if (ended) return err(ended);

			if (
				(await delay(pollIntervalMs, deadline.signal)) === "cancelled"
			) {
				return err(
					readinessEnded(deadline, timeoutMs, pending) ??
						new NeonAbortError(
							"Waiting for operations was aborted by its signal.",
						),
				);
			}

			const stillPending: Operation[] = [];
			for (let i = 0; i < pending.length; i++) {
				const op = pending[i];
				const polled = await runBounded(deadline, () =>
					withRetries(
						() =>
							getProjectOperation({
								client,
								path: {
									project_id: op.project_id,
									operation_id: op.id,
								},
								throwOnError: false,
								signal: deadline.signal,
							}),
						retries,
						deadline,
					),
				);

				// Classify from the deadline first: an aborted poll is a transport
				// failure with no response, which toNeonError would report as a network
				// error. The in-flight op is still outstanding.
				const outstanding = [...stillPending, ...pending.slice(i)];
				const stopped = readinessEnded(
					deadline,
					timeoutMs,
					outstanding,
				);
				if (stopped) return err(stopped);
				if (polled === undefined) {
					return err(toNeonError(undefined, undefined));
				}

				const { data, error, response } = polled;
				if (error || !data) return err(toNeonError(error, response));

				const current = data.operation;
				if (FAILURE.has(current.status)) {
					return err(operationFailed(current));
				}
				if (!SUCCESS.has(current.status)) stillPending.push(current);
			}
			pending = stillPending;
		}

		return ok(undefined);
	} finally {
		deadline.dispose();
	}
}

interface PolledRead<T> {
	data?: T | undefined;
	error?: unknown;
	request?: Request | undefined;
	response?: Response | undefined;
}

/**
 * Poll `read` until `settled` accepts its body, under the same budget and error contract
 * as {@link waitForOperations}. For resources whose asynchronous changes report a pending
 * flag instead of returning operations. A timeout carries no operations to resume from.
 *
 * The first read is immediate and later reads are `pollIntervalMs` apart, so a budget
 * shorter than one interval still observes the state once. Each read is retried under
 * `retries` within the same budget.
 */
export async function pollUntil<T>(
	read: (signal: AbortSignal | undefined) => Promise<PolledRead<T>>,
	settled: (data: T) => boolean,
	what: string,
	retries: number,
	options: WaitForOptions = {},
): Promise<NeonResult<T>> {
	const pollIntervalMs = options.pollIntervalMs ?? 1000;
	const timeoutMs = options.timeoutMs ?? 300_000;
	const deadline = createDeadline(timeoutMs, options.signal);
	const ended = (): NeonAbortError | NeonWaitTimeoutError | undefined => {
		const source = deadline.source();
		if (source === "caller") {
			return new NeonAbortError(
				`Waiting for ${what} was aborted by its signal.`,
			);
		}
		if (source === "timeout") {
			return new NeonWaitTimeoutError(
				`Timed out after ${timeoutMs}ms waiting for ${what}.`,
				{ timeoutMs, operations: [] },
			);
		}
		return undefined;
	};

	try {
		while (deadline.source() === undefined) {
			const polled = await runBounded(deadline, () =>
				withRetries(() => read(deadline.signal), retries, deadline),
			);
			const stopped = ended();
			if (stopped) return err(stopped);
			if (polled === undefined) {
				return err(toNeonError(undefined, undefined));
			}
			const { data, error, response } = polled;
			if (error !== undefined || data === undefined || data === null) {
				return err(toNeonError(error, response));
			}
			if (settled(data)) return ok(data);

			if (
				(await delay(pollIntervalMs, deadline.signal)) === "cancelled"
			) {
				break;
			}
		}
		return err(
			ended() ??
				new NeonAbortError(
					`Waiting for ${what} was aborted by its signal.`,
				),
		);
	} finally {
		deadline.dispose();
	}
}

function operationTarget(op: Operation): string {
	return [
		`project ${op.project_id}`,
		op.branch_id ? `branch ${op.branch_id}` : undefined,
		op.endpoint_id ? `compute ${op.endpoint_id}` : undefined,
	]
		.filter((part) => part !== undefined)
		.join(", ");
}

function operationFailed(op: Operation): NeonOperationError {
	const detail = op.error ? `: ${op.error}` : "";
	return new NeonOperationError(
		`Operation ${op.id} (${op.action}) on ${operationTarget(op)} ended with status "${op.status}"${detail}. ` +
			"Neon accepted the request, so part of the change may already be applied. Wait for the project's other operations to finish, then check the current state of these resources before retrying.",
		{ operationId: op.id, status: op.status },
	);
}

/** Type guard: does a response body carry an `operations` array we can wait on? */
export function hasOperations(
	data: unknown,
): data is { operations: Operation[] } {
	return (
		typeof data === "object" &&
		data !== null &&
		"operations" in data &&
		Array.isArray(data.operations)
	);
}
