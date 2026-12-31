import type {
	FunctionLoad,
	NeonFunctionDeploymentSnapshot,
} from "@neon/config";

const FIRST_POLL_DELAY_MS = 200;
const POLL_INTERVAL_MS = 2_000;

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
	| { kind: "superseded"; currentId: number }
	| { kind: "unknown"; reason: string };

/**
 * Wait until it is known whether a `completed` deployment loads. One that loads is known
 * after one request. For any other answer, Neon's own verdict decides: it arrives as the
 * status `failed`, and by then the previous deployment serves requests again. That verdict
 * doesn't always come, so after 45 seconds a second answer decides.
 */
export async function waitForFunctionLoad(
	options: WaitForFunctionLoadOptions,
): Promise<FunctionLoadOutcome> {
	const limit = Number(process.env.NEON_FUNCTIONS_POLL_TIMEOUT_MS);
	const deadline =
		Date.now() + Math.min(limit || LOAD_VERDICT_MS, LOAD_VERDICT_MS);
	for (let isLast = false; ; isLast = true) {
		const load = await options.load();
		// Read after the answer: once Neon has rejected this deployment, the one before
		// it answers.
		let verdict = await readVerdict(options);
		if (load.kind === "loaded" && verdict?.kind !== "failed") return load;
		for (
			let attempt = 0;
			!verdict && !isLast && Date.now() < deadline;
			attempt += 1
		) {
			await new Promise((resolve) =>
				setTimeout(resolve, deploymentPollDelay(attempt)),
			);
			verdict = await readVerdict(options);
		}
		if (verdict) return verdict;
		if (!isLast) continue;
		if (load.kind !== "failed") return load;
		return {
			kind: "failed",
			error: `${load.error.replace(/\.?$/, ".")} Requests still go to this deployment and fail.`,
		};
	}
}

async function readVerdict({
	deploymentId,
	readDeployment,
}: WaitForFunctionLoadOptions): Promise<
	Extract<FunctionLoadOutcome, { kind: "failed" | "superseded" }> | undefined
> {
	const current = await readDeployment();
	if (current === undefined || current.id < deploymentId) return undefined;
	if (current.id > deploymentId) {
		return { kind: "superseded", currentId: current.id };
	}
	if (current.status !== "failed") return undefined;
	return {
		kind: "failed",
		...(current.error === undefined ? {} : { error: current.error }),
	};
}
