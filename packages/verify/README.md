# @neon/verify

Postgres test helpers for races, statement counts, migration locks and buffers read. They run inside your own tests, against any Postgres database, through a [node-postgres](https://node-postgres.com) pool.

This package is new, and its API can change before 1.0.

> **Requirements:** Node.js >= 20.19 or Bun, and `pg` `^8.16.3`.

```sh
npm install pg
npm install --save-dev @neon/verify
```

| Helper | Returns |
| --- | --- |
| [`race`](#race) | What each call returned, after all of them waited on the same lock |
| [`countQueries`](#countqueries) | The number of SQL statements a call sends |
| [`rehearseMigration`](#rehearsemigration) | How long each statement blocks writes, per table, and what breaks deployed code |
| [`buffersRead`](#buffersread) | The buffers a query touches as its table grows |

A helper that cannot measure what it promises throws `InconclusiveError`. Its message says what to change.

## A complete example

`book` takes a seat in a workshop. The test gives the last seat to two people at once.

```ts
// book.ts
import { Pool } from "pg";

export const pool = new Pool({ connectionString: process.env.DATABASE_URL });

/** Returns whether there was a seat left. */
export async function book(workshopId: number) {
  const { rowCount } = await pool.query(
    "UPDATE workshops SET seats = seats - 1 WHERE id = $1 AND seats > 0",
    [workshopId],
  );
  return rowCount === 1;
}
```

The tests write rows, so give them a database of their own. On Neon that is a branch, which starts with the tables and rows of its parent:

```sh
neon branches create --name test --no-secrets
neon env pull --branch test --file .env.test.local
```

Vitest and Bun stop a test after 5 seconds. A race against a remote database can take longer, and so can the wait for the error that says why the calls did not race. So both examples allow 30.

### With Vitest

```ts
// vitest.config.ts
import { existsSync } from "node:fs";
import { defineConfig } from "vitest/config";

if (existsSync(".env.test.local")) process.loadEnvFile(".env.test.local");

export default defineConfig({ test: { testTimeout: 30_000 } });
```

```ts
// book.test.ts
import { race } from "@neon/verify";
import { expect, test } from "vitest";
import { book, pool } from "./book";

test("the last seat goes to one person", async () => {
  const { rows } = await pool.query("INSERT INTO workshops (seats) VALUES (1) RETURNING id");
  const { id } = rows[0];
  const booked = await race(pool, {
    hold: (client) => client.query("SELECT 1 FROM workshops WHERE id = $1 FOR UPDATE", [id]),
    calls: [() => book(id), () => book(id)],
  });
  expect(booked.sort()).toEqual([false, true]);
});
```

Run it with `npx vitest run`.

### With Bun

Bun loads `.env.test.local` itself, so it needs no configuration.

```ts
// book.test.ts
import { race } from "@neon/verify";
import { expect, setDefaultTimeout, test } from "bun:test";
import { book, pool } from "./book";

setDefaultTimeout(30_000);

test("the last seat goes to one person", async () => {
  const { rows } = await pool.query("INSERT INTO workshops (seats) VALUES (1) RETURNING id");
  const { id } = rows[0];
  const booked = await race(pool, {
    hold: (client) => client.query("SELECT 1 FROM workshops WHERE id = $1 FOR UPDATE", [id]),
    calls: [() => book(id), () => book(id)],
  });
  expect(booked.sort()).toEqual([false, true]);
});
```

Run it with `bun test`.

## `race`

```ts
import { race } from "@neon/verify";

test("the last seat goes to one person", async () => {
  const statuses = await race(pool, {
    hold: (client) => client.query("SELECT 1 FROM workspaces WHERE id = $1 FOR UPDATE", [id]),
    calls: [() => join("ana"), () => join("ben")],
  });
  expect(statuses.sort()).toEqual([201, 409]);
});
```

`hold` takes a lock that every call needs. `race` starts the calls one after another, each once the one before it is blocked, then releases the lock. A call that reads stale data before it reaches the lock fails this test on every run.

The calls can use another pool, or go through a server in another process, as long as they reach the same database. Each call has to wait on one connection, because Postgres does not say which call a waiting session belongs to. When they share `pool`, it needs one connection per call plus one. `timeoutMs` (default 5000) limits the wait for each call to block.

## `countQueries`

```ts
import { countQueries } from "@neon/verify";

test("listing tasks takes the same queries for 5 or 50", async () => {
  const small = await countQueries(pool, () => listTasks({ limit: 5 }));
  const large = await countQueries(pool, () => listTasks({ limit: 50 }));
  expect(large).toBe(small);
});
```

Only statements sent through `pool` count. `BEGIN`, `COMMIT` and failed statements are included.

## `rehearseMigration`

```ts
import { rehearseMigration } from "@neon/verify";

const reports = await rehearseMigration(pool, {
  migrations: [
    {
      name: "0008_task_status",
      statements: ["ALTER TABLE tasks ALTER COLUMN status TYPE int USING status::int"],
    },
  ],
});
// [{
//   name: "0008_task_status",
//   blocked: [{ statement: "ALTER TABLE tasks …", table: "tasks", ms: 14012 }],
//   breaking: [{ change: "retyped", table: "tasks", column: "status", from: "text", to: "integer" }],
// }]
```

**It commits the migrations.** Point `pool` at a disposable copy that holds realistic data, such as a new Neon branch, over a direct connection. The pool needs two connections.

A lock lasts until its transaction ends, so `transaction` has to match your migration tool:

| `transaction` | Meaning |
| --- | --- |
| `"all"` (default) | One transaction around every pending migration, as Drizzle does |
| `"each"` | One transaction per migration |
| `"none"` | No transaction, which `CREATE INDEX CONCURRENTLY` needs |

`blocked` lists the table locks that block writes, on tables that existed before the run. Some of them, such as the one `ALTER COLUMN ... TYPE` takes, block reads too. `ms` is the time the server spent on the statements while the lock was held. The network between your tests and the server does not count, but a migration tool that runs far from the database also holds its locks for each round trip. With `"none"`, a statement that can't run in a transaction, a `CALL` and a `DO` are checked about every 10 ms plus one round trip to the server, so a lock that is held for less than that can be missing. An `UPDATE` also blocks other writes to the rows it changed until its transaction ends. Postgres keeps those row locks outside `pg_locks`, so they are not reported.

When the later statements in the transaction together held a lock longer than the statement that took it, the entry also has `prolongedBy`, the slowest of them:

```ts
{
  statement: "ALTER TABLE tasks ADD COLUMN due_date date",
  table: "tasks",
  ms: 21040,
  prolongedBy: { migration: "0002_backfill", statement: "UPDATE tasks SET …", ms: 20990 },
}
```

`breaking` lists what the code that is deployed now can't use after the migration:

| `change` | Meaning | Other fields |
| --- | --- | --- |
| `"removed"` | The table or column is gone | `table`, `column?` |
| `"renamed"` | It has another name or schema, which `to` holds | `table`, `column?`, `to` |
| `"retyped"` | The new type does not take or return every value as before | `table`, `column`, `from`, `to` |
| `"required"` | The column is `NOT NULL` without a default, and was not before | `table`, `column` |

An entry without `column` is about the table. Names are the old ones, quoted where SQL needs it, such as `'"dueDate"'`, and with the schema for a table outside `public`. A new table, an optional column, a wider `varchar` or `numeric` and a new enum value are not listed. `integer` to `bigint` is, because node-postgres returns a `bigint` as a string. Constraints, triggers, functions and views are not compared.

Every migration is compared with the schema before the first one, so a column that one pending migration adds and the next one renames is not listed. To rehearse them in several calls, pass that schema to each:

```ts
import { readSchema, rehearseMigration } from "@neon/verify";

const deployed = await readSchema(pool);
for (const migration of pending) {
  await rehearseMigration(pool, { migrations: [migration], deployed });
}
```

A failing statement throws `MigrationStatementError` with `migration`, `statement` and the Postgres error as `cause`.

## `buffersRead`

```ts
import { buffersRead } from "@neon/verify";

test("the newest tasks stay cheap to read", async () => {
  const results = await buffersRead(pool, {
    query: { text: "SELECT * FROM tasks WHERE workspace_id = $1 ORDER BY id DESC LIMIT 10", values: [1] },
    sizes: [1_000, 10_000, 100_000],
    seed: (client, first, last) =>
      client.query(
        "INSERT INTO tasks (id, workspace_id, title) SELECT n, n % 50, 'Task' FROM generate_series($1::int, $2::int) AS n",
        [first, last],
      ),
  });
  for (const { buffers } of results) expect(buffers).toBeLessThan(20);
});
```

`seed` inserts rows `first` to `last`. Each result is `{ size, buffers }`, where `buffers` counts the 8 kB pages the query touched in cache or on disk. The rows are rolled back, but Postgres keeps the space they used until the next vacuum, so use a test database.
