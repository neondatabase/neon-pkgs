import { z } from "zod";

/** Whether a deployed Function loads. */
export type FunctionLoad =
	| { kind: "loaded" }
	/** Neon could not load it. `error` is its reason, such as the message of a thrown error. */
	| { kind: "failed"; error: string }
	/** No answer about the Function: it could not be reached, or something else answered. */
	| { kind: "unknown"; reason: string };

/** Neon itself gives up loading a Function after 30 seconds. */
const LOAD_TIMEOUT_MS = 35_000;

const answerSchema = z.object({
	code: z.string(),
	message: z.string().optional(),
});

/**
 * Check that the deployed Function at `invocationUrl` loads, without calling its handler, so
 * a schedule or a webhook does no work for it. Neon loads the Function for every request,
 * but answers paths below `/__neon/` itself: with 404 `not_found` once it has loaded. The
 * answer is about the deployment that serves the URL now, which after a rollback is an older one.
 */
export async function checkFunctionLoad(
	invocationUrl: string,
): Promise<FunctionLoad> {
	let status: number;
	let body: string;
	try {
		const response = await fetch(
			`${invocationUrl.replace(/\/+$/, "")}/__neon/check`,
			{
				redirect: "manual",
				signal: AbortSignal.timeout(LOAD_TIMEOUT_MS),
			},
		);
		status = response.status;
		body = await response.text();
	} catch (error) {
		return {
			kind: "unknown",
			reason: `${invocationUrl} could not be reached (${connectionError(error)})`,
		};
	}
	const answer = parseAnswer(body);
	if (status === 404 && answer?.code === "not_found") {
		return { kind: "loaded" };
	}
	if (
		status === 502 &&
		(answer?.code === "function_load_failed" ||
			answer?.code === "function_unavailable")
	) {
		return { kind: "failed", error: answer.message ?? answer.code };
	}
	return {
		kind: "unknown",
		reason: `${invocationUrl} answered HTTP ${status}${answer ? ` (${answer.code})` : ""}`,
	};
}

function parseAnswer(body: string): z.infer<typeof answerSchema> | undefined {
	try {
		return answerSchema.parse(JSON.parse(body));
	} catch {
		// Not from the Function: a proxy or a firewall answers in a format of its own.
		return undefined;
	}
}

/**
 * `fetch` says only "fetch failed" and keeps the reason in `cause`. That one has a code but
 * no message when a host has several addresses and none of them answered.
 */
function connectionError(error: unknown): string {
	if (!(error instanceof Error)) return String(error);
	const { cause } = error;
	if (!(cause instanceof Error)) return error.message;
	return cause.message || ("code" in cause ? String(cause.code) : cause.name);
}
