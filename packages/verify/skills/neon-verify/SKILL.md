---
name: neon-verify
description: Use when testing Postgres code with @neon/verify, or when a test has to prove that concurrent requests are safe, that a list sends no query per row, that a migration does not block writes, or that a query stays cheap as its table grows.
---

# @neon/verify

`race`, `countQueries`, `rehearseMigration` and `buffersRead` run inside the project's own tests. Their options are in the [README](../../README.md).

```ts
import { race } from "@neon/verify";
import type { Pool } from "pg";

// The code under test. Its UPDATE waits for the lock on the row.
async function takeSeat(pool: Pool) {
	const { rowCount } = await pool.query(
		"UPDATE workspaces SET seats = seats - 1 WHERE id = 1 AND seats > 0",
	);
	return rowCount === 1 ? 201 : 409;
}

// `pool` needs one connection per call and one for `hold`.
export const raceForLastSeat = (pool: Pool) =>
	race(pool, {
		hold: (client) =>
			client.query("SELECT 1 FROM workspaces WHERE id = 1 FOR UPDATE"),
		calls: [() => takeSeat(pool), () => takeSeat(pool)],
	});
```

With one seat left, the sorted result is `[201, 409]`.

- Test concurrency with `race`. Calls in a `Promise.all` can run one after another, so that test can pass while the bug is there.
- Don't catch `InconclusiveError`. It means that nothing was measured.
- `rehearseMigration` commits. Pass a pool with a direct connection to a disposable branch that holds realistic data, and set `transaction` to what the project's migration tool does.
