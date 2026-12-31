import { randomBytes } from "node:crypto";
import { retryOnLock } from "../api.js";
import { log } from "../log.js";
import type { CommonProps } from "../types.js";
import { commandLine } from "../utils/cli_name.js";
import type { ResolvedBranchRef } from "../utils/enrichers.js";

/** Neon deletes the branch after this when the process is killed before it can. */
const EXPIRES_AFTER_MS = 60 * 60 * 1000;

const SIGNALS = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 } as const;

export class Interrupted extends Error {
	override readonly name = "Interrupted";
	constructor(readonly exitCode: number) {
		super("Interrupted.");
	}
}

/**
 * Runs `work` with a new child of `parent` and deletes that child afterwards, also when `work`
 * fails or the process is interrupted. An interruption aborts the signal that `work` gets with
 * an {@link Interrupted}, and `work` has to settle soon after that.
 */
export const withChildBranch = async <T>(
	props: Pick<CommonProps, "apiClient"> & { projectId: string },
	parent: ResolvedBranchRef,
	work: (branchId: string, signal: AbortSignal) => Promise<T>,
): Promise<T> => {
	const controller = new AbortController();
	const { signal } = controller;
	// The listeners stay until the branch is gone: package managers forward a Ctrl-C the
	// terminal has already delivered, and the second one must not end the process first.
	const listeners = Object.entries(SIGNALS).map(([name, exitCode]) => {
		const listener = () => controller.abort(new Interrupted(exitCode));
		process.on(name, listener);
		return () => process.removeListener(name, listener);
	});
	try {
		const child = await createChild(props, parent);
		let result: T;
		try {
			signal.throwIfAborted();
			result = await work(child.id, signal);
		} finally {
			await deleteChild(props, child);
		}
		signal.throwIfAborted();
		return result;
	} finally {
		for (const remove of listeners) remove();
	}
};

/** What `work` returns, unless `signal` aborts first. `work` itself goes on in that case. */
export const untilAborted = <T>(
	signal: AbortSignal,
	work: Promise<T>,
): Promise<T> =>
	new Promise((resolve, reject) => {
		const stop = () => reject(signal.reason);
		if (signal.aborted) stop();
		signal.addEventListener("abort", stop, { once: true });
		work.then(resolve, reject);
	});

type Child = { id: string; name: string };

const createChild = async (
	{ apiClient, projectId }: Parameters<typeof withChildBranch>[0],
	parent: ResolvedBranchRef,
): Promise<Child> => {
	const name = `verify-${randomBytes(4).toString("hex")}`;
	const { data } = await retryOnLock(() =>
		apiClient.createProjectBranch(projectId, {
			branch: {
				name,
				parent_id: parent.branchId,
				expires_at: new Date(
					Date.now() + EXPIRES_AFTER_MS,
				).toISOString(),
			},
			endpoints: [{ type: "read_write" }],
		}),
	).catch((error: unknown) => {
		log.info(
			"Could not create a temporary branch from %s, so nothing was run. If the API key can't create one, or the project is at its limit of branches, pass --in-place with a development branch instead.",
			parent.branchName,
		);
		throw error;
	});
	const { branch } = data;
	if (
		branch.id === parent.branchId ||
		branch.parent_id !== parent.branchId ||
		branch.project_id !== projectId ||
		branch.name !== name ||
		branch.default
	) {
		throw new Error(
			`Neon answered with branch ${branch.id}, which is not the child of ${parent.branchId} that was requested. Nothing was applied or deleted.`,
		);
	}
	log.info(
		"Created branch %s (%s) from %s.",
		name,
		branch.id,
		parent.branchName,
	);
	return { id: branch.id, name };
};

const deleteChild = async (
	{ apiClient, projectId }: Parameters<typeof withChildBranch>[0],
	child: Child,
): Promise<void> => {
	try {
		await retryOnLock(() =>
			apiClient.deleteProjectBranch(projectId, child.id),
		);
		log.info("Deleted branch %s.", child.name);
	} catch (error) {
		// The result of the rehearsal stands, so this does not replace it.
		log.warning(
			"Could not delete branch %s: %s\nIt expires within an hour. To delete it now, run `%s`.",
			child.name,
			error instanceof Error ? error.message : String(error),
			commandLine(`branches delete ${child.id}`, [
				["--project-id", projectId],
			]),
		);
	}
};
