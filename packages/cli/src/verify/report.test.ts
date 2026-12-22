import { expect, test } from "vitest";
import { formatChecks, formatMs, reportOf } from "./report.js";

test("prints each table blocked longer than the limit under its migration", () => {
	expect(
		formatChecks(
			[
				{
					name: "0007_add_due_date",
					status: "ok",
					blocked: [
						{ table: "tasks", statement: "A", blocked_ms: 4 },
					],
				},
				{
					name: "0008_task_status",
					status: "fail",
					blocked: [
						{
							table: "tasks",
							statement: "ALTER\n  A",
							blocked_ms: 14_200,
						},
						{
							table: "users",
							statement: "ALTER B",
							blocked_ms: 1000,
						},
						{
							table: '"Team"',
							statement: "ALTER C",
							blocked_ms: 1460,
						},
					],
				},
			],
			1000,
		),
	).toBe(`0007_add_due_date  ok
0008_task_status   FAIL  blocked writes to "tasks" for 14 s
                         ALTER A
                         blocked writes to "Team" for 1.5 s
                         ALTER C
`);
});

test("prints the statement that took a lock and the one that made it last", () => {
	const blocked = (migration: string) => ({
		table: "tasks",
		statement: "ALTER A",
		blocked_ms: 21_040,
		prolonged_by: { migration, statement: "UPDATE\n B", ms: 20_990 },
	});
	expect(
		formatChecks(
			[
				{
					name: "0001",
					status: "fail",
					blocked: [blocked("0002"), blocked("0001")],
					reason: "One transaction.",
				},
			],
			1000,
		),
	).toBe(`0001  FAIL  blocked writes to "tasks" for 21 s
            ALTER A
            The lock was held while 0002 ran for 21 s:
            UPDATE B
            blocked writes to "tasks" for 21 s
            ALTER A
            The lock was held while a later statement ran for 21 s:
            UPDATE B
            One transaction.
`);
});

test("a failure outranks an inconclusive check, which outranks a pass", () => {
	const statuses = (...all: ("ok" | "fail" | "inconclusive")[]) =>
		reportOf(all.map((status) => ({ name: status, status }))).status;
	expect(statuses("ok", "inconclusive", "fail")).toBe("fail");
	expect(statuses("ok", "inconclusive")).toBe("inconclusive");
	expect(statuses("ok")).toBe("ok");
	expect(statuses()).toBe("ok");
});

test("durations", () => {
	expect([999, 1000, 1449, 9950, 14_499].map(formatMs)).toEqual([
		"999 ms",
		"1 s",
		"1.4 s",
		"9.9 s",
		"14 s",
	]);
});
