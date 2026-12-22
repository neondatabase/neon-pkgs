import { expect, test } from "vitest";
import { runsConcurrently } from "./rehearse.js";

const file = (...statements: string[]) =>
	runsConcurrently([{ name: "001", statements }]);

test("only a concurrent index statement runs outside a transaction", () => {
	expect(
		file(
			"ALTER TABLE a ADD b int;",
			"CREATE INDEX CONCURRENTLY i ON a (b);",
		),
	).toBe(true);
	expect(file("-- why\n/* and how */ drop index concurrently i")).toBe(true);
	expect(file("REINDEX (VERBOSE) TABLE CONCURRENTLY a")).toBe(true);
	expect(file("-- not concurrently\nALTER TABLE a ADD b int;")).toBe(false);
	expect(
		file(
			"/* later: /* */ CREATE INDEX CONCURRENTLY i ON a (b); */ SELECT 1",
		),
	).toBe(false);
	expect(file("INSERT INTO a VALUES ('CREATE INDEX CONCURRENTLY')")).toBe(
		false,
	);
	expect(file("CREATE INDEX concurrently_built ON a (b)")).toBe(false);
});
