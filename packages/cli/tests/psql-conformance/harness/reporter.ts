// Custom vitest reporter that prints the conformance headline:
//
//   Conformance: 142/180 passed (12 todo, 4 skipped)
//
// Vitest already counts pass/fail/skip/todo natively; the reporter
// just totals across the tree so we get a single end-of-run summary.

import type { Reporter, TestCase, TestModule } from "vitest/node";
import { log } from "./util-log.js";

type Counters = {
	pass: number;
	fail: number;
	skipped: number;
	todo: number;
};

export default class ConformanceReporter implements Reporter {
	onTestRunEnd(
		testModules: ReadonlyArray<TestModule>,
		errors: ReadonlyArray<unknown>,
	): void {
		const counters: Counters = {
			pass: 0,
			fail: 0,
			skipped: 0,
			todo: 0,
		};
		for (const testModule of testModules) {
			for (const test of testModule.children.allTests()) {
				classify(test, counters);
			}
		}
		const total = counters.pass + counters.fail;
		const coverage =
			total === 0 ? 0 : Math.round((counters.pass / total) * 10000) / 100;
		const headline =
			`Conformance: ${counters.pass}/${total} passed ` + `(${coverage}%)`;

		log("---");
		log(headline);
		if (counters.fail > 0) {
			log(`  failures: ${counters.fail}`);
		}
		if (counters.todo > 0) {
			log(`  todo: ${counters.todo}`);
		}
		if (counters.skipped > 0) {
			log(`  skipped: ${counters.skipped}`);
		}
		if (errors.length > 0) {
			log(`  reporter-level errors: ${errors.length}`);
		}
		log("---");
	}
}

function classify(test: TestCase, counters: Counters): void {
	switch (test.result().state) {
		case "passed":
			counters.pass += 1;
			break;
		case "failed":
			counters.fail += 1;
			break;
		case "skipped":
			if (test.options.mode === "todo") counters.todo += 1;
			else counters.skipped += 1;
			break;
		default:
			// 'pending' — treat as skip for accounting.
			counters.skipped += 1;
	}
}
