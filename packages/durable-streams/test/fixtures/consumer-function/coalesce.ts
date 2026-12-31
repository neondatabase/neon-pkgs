/**
 * Returns a function to call after each change. A run of `work` covers the changes from before
 * it started, so a change during a run always gets the next one. The request that asks for a
 * run passes it to `retain`, and no request waits for more than one run besides its own.
 * `work` must handle its own errors.
 */
export function coalesce(
	work: () => Promise<void>,
	retain: (run: Promise<void>) => void,
): () => void {
	let last = Promise.resolve();
	let queued = false;
	return () => {
		if (queued) return;
		queued = true;
		last = last.then(() => {
			queued = false;
			return work();
		});
		retain(last);
	};
}
