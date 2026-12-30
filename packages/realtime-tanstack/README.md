# @neon/realtime-tanstack

TanStack DB integration for [`@neon/realtime`](../realtime). It consumes raw
live-query events while TanStack DB owns collection materialization and local
reactive queries.

> **Status:** Realtime is experimental. Its APIs may change before a stable
> release.

## Install

```bash
npm install @neon/realtime @neon/realtime-tanstack \
  @tanstack/db @standard-schema/spec
```

> **Requirements:** Node.js >= 20.19, `@neon/realtime` 0.3, and TanStack DB
> 1.x starting with 1.0.0-rc.1. All three supporting libraries are peer
> dependencies.

## Usage

Create a collection from a shared Realtime client and a sealed query returned
by the application backend:

```ts
import { createRealtimeClient, realtimeCollectionOptions } from "@neon/realtime-tanstack";
import { createCollection } from "@tanstack/db";

const client = createRealtimeClient({
  url: realtimeUrl, // NEON_REALTIME_URL; see "Install" in @neon/realtime
});
const query = await sealTodos();

export const todos = createCollection(realtimeCollectionOptions({
  id: "todos",
  client,
  query,
  refreshQuery: sealTodos,
  getKey: (todo) => todo.id,
}));
```

You don't need `RealtimeProvider` from `@neon/realtime-react`. Pass the client
to `realtimeCollectionOptions()` and read the collection with TanStack DB, for
example with `useLiveQuery` from `@tanstack/react-db`. `RealtimeProvider` and
`useRealtimeClient()` are only one way to share a client through React context.

`client`, `query`, and `getKey` are required. `getKey` must return a
stable unique string or number for every row. Standard collection options such
as `id`, `schema`, garbage collection, collation, and mutation handlers are
forwarded to TanStack DB.

The sealed query preserves its live row type, including values such as `Date`,
through JSON-aware RPC typing.

The integration synchronizes eagerly by default. It applies each complete-row replacement
or incremental change batch as one TanStack sync transaction. Realtime
`connecting` maps to a loading collection until the first complete result and
`live` maps to ready. Once ready, a collection retains its usable rows while a
subscription is `connecting` or `stale` and reports the interruption through
`collection.health.failureReason`. A later `live` state clears that recoverable
failure.

A terminal error before the first result puts the collection into its `error`
state. After the collection is ready, a terminal error keeps the last rows and
the `ready` status while exposing the failure through `collection.health.error`.
Framework live-query hooks report the latter as `isSyncError`.

This adapter represents an **unordered keyed collection**. It synchronizes
membership and values and explicitly ignores move operations. TanStack's local
queries can establish their own order; collection iteration does not preserve
the server sequence, including for a query with `ORDER BY` or `LIMIT`. Use the
core materialized API or React integration when server order is required.
Deploy a server accepting `neon.realtime.v4` before upgrading core and this
adapter together. Finite subset execution is additionally required for
on-demand collections.

## Load query-driven subsets

Set `syncMode: "on-demand"` and provide `sealSubset`. TanStack plans the data
needed by its queries; the adapter sends that demand to your sealing callback,
reads the returned subsets through Realtime, and materializes their updates.

```ts
const customers = createCollection(realtimeCollectionOptions({
  id: "customers",
  client,
  query: sealedQuery,
  syncMode: "on-demand",
  refreshQuery: sealer.seal,
  sealSubset: sealer.sealSubset,
  getKey: (customer) => customer.id,
}));
```

`sealer` can come from core's `createQuerySealer`, using your authenticated
transport and the shared endpoint below. You can also supply independent
`refreshQuery` and `sealSubset` callbacks that call separate routes or server
functions. `sealSubset({ demand, signal })` returns a nonempty array of sealed
subsets; cancellation is separate from the serialized demand.

Use normal TanStack queries over the collection. The adapter opens one raw
on-demand subscription and becomes ready after admission. It discards live row
payloads until its first subset load starts, while still processing stream
state and transaction confirmations. From then on it retains subset rows and
subsequent live upserts for the authorized parent, and applies removals. Rows
remain cached when a query releases its demand; eviction is deferred.

For ordered loading, choose local comparisons compatible with the PostgreSQL
field and its collation. This numeric-ID example uses TanStack's normal order
hints and a bounded window:

```ts
const firstPage = createLiveQueryCollection({
  query: (q) => q.from({ customer: customers })
    .orderBy(({ customer }) => customer.id, {
      direction: "asc",
      stringSort: "lexical",
    })
    .limit(50),
});
```

`stringSort` applies to string values and does not change the database collation.
The compiler preserves PostgreSQL ordering; it does not translate JavaScript
locale options into a database collation.

`createLiveQueryCollection` comes from `@tanstack/db`. Follow TanStack's index
guidance for ordered on-demand windows; for example, configure the source
collection with `autoIndex: "eager"` and `defaultIndexType: BTreeIndex`, importing
`BTreeIndex` from `@tanstack/db`. Index configuration and loading plans remain
owned by TanStack.

A load completes once all its establishing TanStack commits are queryable.
This includes writes held behind optimistic mutations. `utils.awaitTxId()`
keeps confirming the stream's committed transactions so those mutations can
finish. Subset-specific failures reject their load while keeping cached rows
and the live subscription usable. A reset clears synced rows and completed
coverage, cancels obsolete work, and lets TanStack re-establish active demand.
A continuity-preserving reconnect retains them.

Identical completed demand can be reused, and unabortable identical pending
requests can share work. TanStack's `refetch: true` requests fresh reads.
Independently cancellable requests remain separate. Parent renewal still uses
the existing `refreshQuery` callback and the raw subscription's scheduler.

Use an unordered incremental parent without top-level ordering, limit or offset.
Deploy a Realtime backend supporting protocol v4 and finite subset reads before
using on-demand collections. TanStack owns reset/reload recovery request shapes,
including its current ordered-query recovery policy.

## PostgreSQL-compatible value representations

The `createRealtimeClient` export from this package applies `tanstackParsers`
automatically. Pass `parsers` to override individual entries:

```ts
import { createRealtimeClient, realtimeCollectionOptions } from "@neon/realtime-tanstack";

const client = createRealtimeClient({ url });
const options = realtimeCollectionOptions({
  client,
  query: sealedQuery,
  getKey: (row) => String(row.id),
});
```

The preset decodes `int8` as `bigint` and preserves `date`, `timestamp`, and
`timestamptz` as their original PostgreSQL text, including microseconds.
`numeric`/`decimal` keep the core string representation; other types retain the
core defaults. Scalar overrides also apply inside known PostgreSQL array types.
The parsers apply to all subscriptions on that client. If you construct a client
with `@neon/realtime/client` instead, pass the separately exported `tanstackParsers`
preset explicitly. The core factory keeps its existing defaults.

Use matching TypeScript row types, optimistic values and initial/SSR data.
For example, configure Drizzle bigint columns with `mode: "bigint"` and temporal
columns with `mode: "string"`; raw SQL and Kysely row declarations should describe
those same decoded values. The preset does not rewrite the sealed query's
TypeScript row type. Bigints require a serializer that restores `bigint` before hydration. Realtime
emits ISO-style temporal text in UTC; application literals should use the same
spelling. Lexical temporal ordering assumes compatible formats and ordinary
four-digit-year values. Different offset spellings, extended/BC years and
special values need an application-specific comparison contract.

### Drizzle bigint columns and counts

The Drizzle adapter compiles SQL and parameters; it does not apply Drizzle's
result decoders or `.mapWith()` callbacks. It preserves the inferred row type,
so TypeScript alone cannot catch incompatible client parsers.

Use `mode: "bigint"` with this package's default client and
`getKey: (row) => String(row.id)` for bigint keys. TanStack DB accepts string or
number keys, not bigint keys. Optimistic rows must still contain bigint IDs;
stringifying the key does not convert the row itself.

Drizzle's `count()` and `countDistinct()` also promise a number through a
Drizzle-side conversion that Realtime does not execute. PostgreSQL returns
`int8`, so this client decodes the result as `bigint` by default. For
`bigint({ mode: "number" })` and Drizzle counts, configure an `int8` parser that
returns numbers and rejects values outside JavaScript's safe integer range. The
adapter accepts these queries without a parser declaration; the application is
responsible for matching its client parser to its selected types.

Alternatively, keep the default parser and use an explicitly bigint-typed SQL
count, or cast the SQL count to `integer` if it fits PostgreSQL's signed 32-bit
range; `sql<number>` by itself performs no conversion. See the
[Drizzle bigint and count examples](../realtime-drizzle/README.md#bigint-columns-and-counts).

Parser overrides are client-wide by PostgreSQL type. They cannot automatically
honor different Drizzle modes for two `int8` results on the same client. Changing
the parser does not change the schema or the query's inferred TypeScript type.

## Restarts and expired queries

TanStack DB cleans up a collection that nothing has observed for its `gcTime`
and starts it again when something observes it, and `collection.reload()`
starts a new sync run. Each new run subscribes with the newest sealed query the
collection has: the last one `refreshQuery` returned, or `query` if it never
refreshed. If that query has expired, the run calls `refreshQuery` straight
away and loads once the fresh query is accepted. Without `refreshQuery`, a run
that starts after the query expired never receives rows: a restarted
collection stays loading and a reload never completes. Pass `refreshQuery` to
any collection that can outlive its query.

## Optimistic mutations

Use TanStack DB mutation handlers normally. Have the application mutation
endpoint return the PostgreSQL transaction ID captured inside the write
transaction, then explicitly wait for the live query to observe it:

```ts
const todos = createCollection(realtimeCollectionOptions({
  id: "todos",
  client,
  query,
  refreshQuery: sealTodos,
  getKey: (todo) => todo.id,
  onUpdate: async ({ transaction, collection }) => {
    const todo = transaction.mutations[0].modified;
    const response = await fetch(`/api/todos/${todo.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ completed: todo.completed }),
    });
    if (!response.ok) throw new Error("Could not update todo");

    const { txid } = (await response.json()) as { txid: string };
    try {
      await collection.utils.awaitTxId(txid, 10_000);
    } catch (error) {
      // The write is saved, so the mutation must not fail. The row shows its
      // previous value until the live update arrives.
      console.warn("Todo saved, but its live update has not arrived", error);
    }
  },
}));
```

`awaitTxId()` also handles the race where the live batch arrives before the HTTP
response. It resolves after covered row changes enter TanStack DB's causal sync
queue and waits indefinitely by default. Pass an optional timeout in milliseconds
to bound the wait. Pending and subsequent waits reject if synchronization stops
terminally; cleanup of an active synchronization run also rejects an outstanding
wait.

If the collection hasn't started syncing yet, `awaitTxId()` waits for it to
start, within the same timeout. It doesn't start synchronization itself.
TanStack DB starts it for `insert()`, `update()`, and `delete()`, so mutation
handlers are covered; anywhere else, make sure something observes or preloads
the collection, or pass a timeout. Cleanup before synchronization starts has
no active sync run to cancel, so an outstanding wait continues into the next
run. If starting that run fails, the wait rejects with the same error.

`awaitTxId()` does not determine whether a transaction committed, so pass only
the ID of a transaction known to have committed.

For SSR, use TanStack DB's normal `DbClient`, dehydration, and
`HydrationBoundary` APIs with stable collection IDs. The server seeds a
request-scoped collection with the initial rows; the browser hydrates it and
starts ordinary Realtime synchronization. Do not pass `initialData` to
`realtimeCollectionOptions()` because TanStack DB owns collection hydration.
Ensure the application's serializer or decoder restores values such as `Date`
before hydrating. The live row type describes decoded values, not their JSON
representation; the adapter does not deserialize HTTP or SSR payloads.

## Seal TanStack demand on the server

`createSubsetSealer` binds SDK-serialized loading demand to an authorized parent
query. It works with raw SQL, Drizzle and Kysely parents and always retains all
parent output columns, including aliases and named computed columns.

```ts
import { createSubsetSealer } from "@neon/realtime-tanstack/server";
import { createQueryHandler } from "@neon/realtime/server";

// Application code authenticates this request and scopes customerQuery.
const query = realtime.query(customerQuery);
const sealSubset = createSubsetSealer(query, {
  validate(demand) {
    if (demand.limit === undefined || demand.limit > 100 || demand.cursor) {
      throw new Error("This endpoint requires a non-cursor read with a limit of at most 100");
    }
  },
});

// Either call sealSubset(serializedDemand) from your own route, or compose
// a shared endpoint that also accepts { type: "query" }.
const handle = createQueryHandler(query, { sealSubset });
const response = await handle(await request.json());
```

This example's application policy requires an explicit limit and rejects cursor
demands. A cursor can expand into an unlimited boundary-tie read plus a limited
continuation, so capping only `demand.limit` does not bound the combined result.
Applications accepting cursor demand must validate the boundary-tie policy too;
the optional validation hook does not impose a universal row cap.

Authentication, transport and the HTTP response belong to the application.
The optional Hono adapter in `@neon/realtime/hono` can expose `handle` as a
typed RPC route. The returned helper retains the demand and row types without
requiring a duplicate application demand schema.

The helper validates the versioned payload, restores native TanStack expressions
and supported literals, applies the optional policy hook, and returns a nonempty
array of sealed subset reads. The hook can be asynchronous and rejects by
throwing. It receives decoded `Date` and bigint literals; it cannot rewrite the
sealed demand. One cursor request can produce a boundary-tie read and a limited
continuation. TanStack owns the requested demand and its query plan.

Only semantic demand crosses the application transport: filters, ordering,
loading bounds and cursor expressions. Abort signals, subscription references
and refetch bookkeeping stay on the client. Literal values are bound parameters.
Object, binary and explicit undefined literals, nested property paths, custom
comparison functions are outside this automatic compiler.

The compiler emits ordinary parameterized PostgreSQL expressions. PostgreSQL
uses its native column types and collations. No database helper functions or
additional source-database objects are required. Custom comparison functions
cannot be transported; locale options are retained in demand for application
validation but do not select a PostgreSQL collation automatically.

Automatic `length` supports text operands, with null mapped to zero. `concat`
supports scalar operands with compatible PostgreSQL and TanStack text
representations. Use application-specific subset sealing for array length or
array and object concatenation.

Use this package's `createRealtimeClient` to preserve bigint precision and
temporal text. Decimal strings sort lexically in TanStack, while
PostgreSQL orders numeric columns numerically. Text ordering, Unicode string
operations, floating-point arithmetic, custom parsers and inconsistent temporal
literal formats can also differ between PostgreSQL and local evaluation. Use
compatible fields, values and collations for ordered/limited demands, or supply
application-specific subset sealing. Parser configuration alone does not make
all JavaScript operations equivalent to PostgreSQL.

The qualified cases in `fixtures/demand-conformance.json` are generated using
the pinned native TanStack evaluator and verified by the backend's finite-read
oracle: Hadron's `subset_tanstack_matches_native_evaluator_oracle` PostgreSQL
test in `pgxn/neon_realtime/src/pg/query/subset_tests.rs`. The SDK's
`src/subset-demand/sql.test.ts` also checks that each fixture payload still
compiles to its recorded SQL and parameters. These cases cover compatible
operands, not universal expression equivalence.
Regenerate after building with
`node packages/realtime-tanstack/scripts/generate-demand-conformance.mjs`.
The adapted cursor expansion's upstream license is in `THIRD_PARTY_NOTICES.md`.

## API

`realtimeCollectionOptions(config)` returns ordinary TanStack DB collection
options with a Realtime-owned `sync` implementation and an additional
`utils.awaitTxId()` method. The package also exports the corresponding config,
options, and utilities types for reusable collection factories.

`OnDemandRealtimeCollectionConfig` and `SealSubsetFn` describe the on-demand
configuration and application sealing transport. `RealtimeCollectionConfig`
continues to describe the default eager configuration.

The server entry exports `createSubsetSealer`, `SubsetSealer` and
`ValidateSubsetFn`. Both entries export the `SubsetDemand` and
`SerializedSubsetDemand` types.

The sealed query determines the row type. Refresh callbacks and collection
options are checked against it rather than weakening it.
