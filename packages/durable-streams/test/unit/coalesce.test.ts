import { expect, test } from "vitest";
import { coalesce } from "../fixtures/consumer-function/coalesce.js";

/** Work that takes a snapshot of `changes` when it starts, and ends when told to. */
function setup() {
	const changes: string[] = [];
	const runs: { saw: string[]; end: () => void }[] = [];
	const retained: Promise<void>[] = [];
	const hint = coalesce(
		() =>
			new Promise<void>((end) => {
				runs.push({ saw: [...changes], end });
			}),
		(run) => retained.push(run),
	);
	const change = (name: string) => {
		changes.push(name);
		hint();
	};
	const settle = () => new Promise((resolve) => setImmediate(resolve));
	return { change, retained, runs, settle };
}

test("a change during any run gets a run that starts after it", async () => {
	const { change, runs, settle } = setup();
	for (const [i, name] of ["a", "b", "c", "d"].entries()) {
		change(name);
		runs[i - 1]?.end();
		await settle();
		expect(runs).toHaveLength(i + 1);
		expect(runs[i]?.saw).toContain(name);
	}
});

test("changes during one run share the next one, and runs never overlap", async () => {
	const { change, retained, runs, settle } = setup();
	change("a");
	await settle();
	for (const name of ["b", "c", "d"]) change(name);
	await settle();
	expect(runs).toHaveLength(1);
	runs[0]?.end();
	await settle();
	expect(runs.map(({ saw }) => saw)).toEqual([["a"], ["a", "b", "c", "d"]]);
	expect(retained).toHaveLength(2);
	runs[1]?.end();
	await settle();
	expect(runs).toHaveLength(2);
});
