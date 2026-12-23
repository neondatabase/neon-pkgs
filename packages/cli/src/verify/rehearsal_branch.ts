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
 * fails or the process is interrupted. An interruption aborts the signal that `work` gets, and
 * rejects with {@link Interrupted}.
 */
export const withChildBranch = async <T>(
	props: Pick<CommonProps, "apiClient"> & { projectId: string },
	parent: ResolvedBranchRef,
	work: (branchId: string, signal: AbortSignal) => Promise<T>,
): Promise<T> => {
	const controller = new AbortController();
	let interruption: Interrupted | undefined;
	let interrupt: (reason: Interrupted) => void = () => {};
	const interrupted = new Promise<never>((_, reject) => {
		interrupt = reject;
	});
	// It can reject while the branch is still being created, before anything awaits it.
	interrupted.catch(() => {});
	// The listeners stay until the branch is gone: package managers forward a Ctrl-C the
	// terminal has already delivered, and the second one must not end the process first.
	const listeners = Object.entries(SIGNALS).map(([signal, exitCode]) => {
		const listener = () => {
			interruption ??= new Interrupted(exitCode);
			interrupt(interruption);
			controller.abort(interruption);
		};
		process.on(signal, listener);
		return () => process.removeListener(signal, listener);
	});
	try {
		const child = await createChild(props, parent);
		let result: T;
		try {
			if (interruption) throw interruption;
			result = await Promise.race([
				work(child.id, controller.signal),
				interrupted,
			]);
		} finally {
			await deleteChild(props, child);
		}
		if (interruption) throw interruption;
		return result;
	} finally {
		for (const remove of listeners) remove();
	}
};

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
	);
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
