# @neon/realtime-drizzle

Drizzle ORM adapter for [`@neon/realtime`](../realtime). It turns a concrete
Drizzle PostgreSQL select into the parameterized SQL accepted by the Realtime
backend SDK while preserving Drizzle's inferred result-row type.
It does not execute Drizzle's result decoders; see the
[result decoding contract](#match-drizzle-result-values-in-the-browser) for
configuring bigint columns and counts.

> **Status:** Realtime is experimental. Its APIs may change before a stable
> release.

## Install

```bash
npm install @neon/realtime @neon/realtime-drizzle drizzle-orm
```

> **Requirements:** Node.js >= 20.19 and `@neon/realtime` 0.3. The backend query
> adapter additionally requires Drizzle ORM 0.45. The core SDK is a peer
> dependency; Drizzle is an optional peer so the client-only entry stays light.

The browser-only parser preset does not import Drizzle. Applications using only
that preset do not need to ship the ORM runtime in their client bundle.

## Usage

Create the backend SDK with the Drizzle adapter, then pass a concrete select
builder directly to `seal()`:

```ts
import { createRealtime } from "@neon/realtime/server";
import { drizzleAdapter } from "@neon/realtime-drizzle";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/neon-http";
import { integer, pgTable, text } from "drizzle-orm/pg-core";

const messages = pgTable("messages", {
  id: integer("id").primaryKey(),
  channelId: text("channel_id").notNull(),
  body: text("body").notNull(),
});

const db = drizzle(process.env.DATABASE_URL!);
const realtime = createRealtime({
  secret: process.env.NEON_REALTIME_SECRET!,
  db: "neondb", // must match the database in your DATABASE_URL; the SDK does not read it
  adapter: drizzleAdapter(),
});

const channelId = "general";
const query = db
  .select({ id: messages.id, body: messages.body })
  .from(messages)
  .where(eq(messages.channelId, channelId));

const sealedQuery = await realtime.seal({ query });
// SealedLiveQuery<{ id: number; body: string }>
```

Sealing performs local encryption and does not execute the query. Keep
this code on the application backend and return the sealed query only after
authenticating the caller and checking that they may observe the requested
data.

The adapter uses Drizzle's SQL and driver-ready parameter values. Parameters
use PostgreSQL OID `0`, so PostgreSQL determines their types from the query
context. This supports Drizzle's built-in PostgreSQL encoders without coupling
the adapter to Drizzle's private parameter metadata.

## Subset queries

Bind the authorized parent once, then build subsets using Drizzle's native
operators over its exposed output fields:

```ts
const parent = realtime.query(query);
const sealedSubset = await parent.sealSubset((subsetQuery, fields) =>
  subsetQuery.where(eq(fields.body, "hello")).orderBy(fields.id).limit(50),
);
```

The callback receives a fresh SELECT builder and typed parent fields. Unselected
columns are unavailable. Named computed outputs and explicit aliases remain
referenceable by their output names. Native column parameter encoders are
preserved. `parent.source` exposes the typed relation for advanced construction,
such as `db.select().from(parent.source)`; pass that select to `sealSubset()`.

The compiled SELECT refers only to `__parent`; the parent SQL and parameters
stay separate. Construction and sealing make no database requests. The subset
must retain the parent's complete projection. The service checks the supported
subset structure when the grant is read.

## Result names and aliases

Realtime receives PostgreSQL result-column names, while Drizzle can map a
different TypeScript key without changing the SQL alias. When a selected key
differs from its database column name, give it an explicit SQL alias matching
the key:

```ts
import { sql } from "drizzle-orm";

const query = db.select({
  messageId: sql<number>`${messages.id}`.as("messageId"),
  body: messages.body,
}).from(messages);
```

The adapter rejects renamed or duplicate result fields that would decode into
the wrong object shape. It currently supports concrete PostgreSQL select
builders from `drizzle-orm` 0.45.x. Raw SQL remains available as an escape
hatch through `rawSql()` from `@neon/realtime/server`.

## API

`drizzleAdapter()` returns the adapter passed to `createRealtime({ adapter })`.
It has no database connection of its own and never executes the query during
sealing.

## Match Drizzle result values in the browser

The separate `@neon/realtime-drizzle/client` entry exports browser-safe result
parser overrides:

```ts
import { createRealtimeClient } from "@neon/realtime/client";
import { drizzleParsers } from "@neon/realtime-drizzle/client";

const client = createRealtimeClient({
  url: realtimeUrl, // NEON_REALTIME_URL; see "Install" in @neon/realtime
  parsers: drizzleParsers,
});
```

The preset keeps PostgreSQL `date` as a string and interprets zone-less
`timestamp` as UTC, matching Drizzle's default PostgreSQL column modes. Other
values use the core node-postgres-compatible defaults.

Realtime deliberately selects one parser per PostgreSQL OID. It does not
execute Drizzle's result decoders, including column `mapFromDriverValue()`
methods and SQL `.mapWith()` callbacks. Drizzle's inferred TypeScript row type
does not configure or validate the Realtime client's runtime values. Applications
must align the client's parsers, optimistic values and SSR-hydrated values with
the selected types. OID overrides affect every value of that PostgreSQL type on
the client, not one selected column.

### Bigint columns and counts

`bigint({ mode: "number" })`, Drizzle's `count()` and `countDistinct()` infer
`number`, but PostgreSQL returns `int8`. Drizzle normally applies its result
decoder to convert that value to a number; Realtime does not run that conversion.
The adapter accepts these queries, but applications must configure a matching
Realtime parser. A TypeScript annotation such as ``sql<number>`count(*)` `` does
not change the PostgreSQL result type or perform a runtime conversion.

For number-mode bigint columns and Drizzle counts, override the client's `int8`
parser. This application-owned example rejects values outside JavaScript's safe
integer range rather than silently losing precision:

```ts
import { pgTypeOids } from "@neon/realtime/client";
import { createRealtimeClient } from "@neon/realtime-tanstack";

const client = createRealtimeClient({
  url: realtimeUrl,
  parsers: {
    [pgTypeOids.int8]: (value) => {
      const number = Number(value);
      if (!Number.isSafeInteger(number)) {
        throw new RangeError("int8 value exceeds JavaScript's safe integer range");
      }
      return number;
    },
  },
});
```

This override also works with the core `createRealtimeClient`. It affects all
`int8` values on that client, including counts and known `int8` array elements;
it cannot also preserve bigint-mode columns as bigint. Keep the schema, selected
row types, optimistic values and hydrated data consistent with that choice.

Without an override, the core client decodes `int8` as a string, while the
client factory from `@neon/realtime-tanstack` decodes it as `bigint`. To keep
that precision-preserving TanStack default, use bigint-mode columns and
stringify bigint collection keys, since TanStack DB accepts only string or
number keys:

```ts
import { bigint } from "drizzle-orm/pg-core";

const notes = pgTable("notes", {
  id: bigint("id", { mode: "bigint" }).primaryKey(),
});
// Realtime row: { id: bigint }; TanStack getKey: (row) => String(row.id)
```

Another option for number-valued counts is to change the SQL result to
`integer` explicitly, only when the count fits PostgreSQL's signed 32-bit
integer range:

```ts
import { sql } from "drizzle-orm";

const query = db.select({
  total: sql<number>`cast(count(*) as integer)`.as("total"),
}).from(messages);
```

Both client presets decode PostgreSQL `integer` as `number`. The cast fails in
PostgreSQL if the count exceeds that range; it does not silently lose precision.
For larger counts with the TanStack preset, use an explicitly bigint-typed SQL
expression such as ``sql<bigint>`count(*)`.as("total")``.

Other column modes, including `date({ mode: "date" })`, string-mode timestamps,
numeric number/BigInt modes and custom decoders, still require corresponding
client parser configuration. The `drizzleParsers` preset is a partial set of OID
overrides, not an implementation of arbitrary Drizzle result decoding.
