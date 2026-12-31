import type {
	FunctionLoad,
	NeonFunctionDeploymentSnapshot,
} from "@neon/config";

const FIRST_POLL_DELAY_MS = 200;
const POLL_INTERVAL_MS = 2_000;
/** From this attempt on, the delay is the steady interval. */
const STEADY_ATTEMPT = 4;

/**
 * Neon marks a deployment that can't load as `failed` about 36 seconds after the build,
 * because it tries a second time after 35 seconds.
 */
const LOAD_VERDICT_MS = 45_000;

/**
 * Delay before poll `attempt` (zero-based). A small function's deployment is usually done
 * within a few hundred milliseconds of the POST, so the first check comes soon and longer
 * builds back off to the steady interval. `override` is a fixed delay for every poll, so
 * tests can poll fast.
 *
 * @internal Shared with the Neon CLI.
 */
export const deploymentPollDelay = (
	attempt: number,
	override: number | undefined = Number(
		process.env.NEON_FUNCTIONS_POLL_INTERVAL_MS,
	) || undefined,
): number =>
	override ?? Math.min(FIRST_POLL_DELAY_MS * 2 ** attempt, POLL_INTERVAL_MS);

export interface WaitForFunctionLoadOptions {
	/** The deployment that was built. */
	deploymentId: number;
	/** Asks Neon to load the function, such as `checkFunctionLoad` of `@neon/config`. */
	load: () => Promise<FunctionLoad>;
	/** Reads the function's most recent deployment, or `undefined` when a read fails. */
	readDeployment: () => Promise<NeonFunctionDeploymentSnapshot | undefined>;
}

export type FunctionLoadOutcome =
	| { kind: "loaded" }
	| { kind: "failed"; error?: string }
	| { kind: "unknown"; reason: string };

/**
 * Wait until it is known whether a `completed` deployment loads. One that loads is known
 * after one request. For any other answer, Neon's own verdict decides: it arrives as the
 * status `failed`, and by then the previous deployment serves requests again. That verdict
 * doesn't always come, so after 45 seconds a second answer decides.
 */
export async function waitForFunctionLoad({
	deploymentId,
	load,
	readDeployment,
}: WaitForFunctionLoadOptions): Promise<FunctionLoadOutcome> {
	const limit = Number(process.env.NEON_FUNCTIONS_POLL_TIMEOUT_MS);
	const deadline =
		Date.now() + Math.min(limit || LOAD_VERDICT_MS, LOAD_VERDICT_MS);

	const first = await load();
	let error = loadError(first);
	for (;;) {
		// Read after the answer, which comes from another deployment once Neon has
		// rejected or replaced this one.
		const verdict = verdictOf(await readDeployment(), deploymentId, error);
		if (verdict) return verdict;
		if (first.kind === "loaded") return first;
		if (Date.now() >= deadline) break;
		await new Promise((resolve) =>
			setTimeout(resolve, deploymentPollDelay(STEADY_ATTEMPT)),
		);
	}

	const second = await load();
	error = loadError(second) ?? error;
	const current = await readDeployment();
	const verdict = verdictOf(current, deploymentId, error);
	if (verdict) return verdict;
	if (second.kind === "failed") {
		return {
			kind: "failed",
			error: `${error} Requests still go to this deployment and fail.`,
		};
	}
	if (second.kind === "unknown") {
		return {
			kind: "unknown",
			reason: `${second.reason}. Call it to find out`,
		};
	}
	// By now Neon can have rejected this deployment, so the one before it can answer.
	return current?.id === deploymentId
		? second
		: { kind: "unknown", reason: "its status could not be read" };
}

/** How Neon starts the reason of a deployment that was built but doesn't load. */
const LOAD_ERROR = "deployed bundle failed to load: ";

/**
 * Whether `error`, the reason of a failed deployment, is about loading and not the build.
 *
 * @internal Shared with the Neon CLI.
 */
export const isLoadError = (error: string | undefined): boolean =>
	error?.startsWith(LOAD_ERROR) === true;

function loadError(load: FunctionLoad): string | undefined {
	return load.kind === "failed"
		? `${LOAD_ERROR}${load.error.replace(/\.?$/, ".")}`
		: undefined;
}

/** What the status says, or `undefined` while it is still `completed`. */
function verdictOf(
	current: NeonFunctionDeploymentSnapshot | undefined,
	deploymentId: number,
	answer: string | undefined,
): FunctionLoadOutcome | undefined {
	if (current === undefined || current.id < deploymentId) return undefined;
	if (current.id > deploymentId) {
		return {
			kind: "unknown",
			reason: `deployment ${current.id} replaced it`,
		};
	}
	if (current.status !== "failed") return undefined;
	const error = current.error ?? answer;
	return { kind: "failed", ...(error === undefined ? {} : { error }) };
}
