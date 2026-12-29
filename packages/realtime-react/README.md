# @neon/realtime-react

React integration for [`@neon/realtime`](../realtime). It provides one shared
`RealtimeClient` through context and exposes materialized subscriptions through
`useLiveQuery()`.

> **Status:** Realtime is experimental. Its APIs may change before a stable
> release.

## Install

```bash
npm install @neon/realtime @neon/realtime-react react
```

> **Requirements:** Node.js >= 20.19, `@neon/realtime` 0.3, and React 18 or 19.
> The core SDK and React are peer dependencies, so applications control their
> installed versions.

## Usage

Create one client for the browser application and provide it near the root:

```tsx
import { createRealtimeClient } from "@neon/realtime/client";
import { RealtimeProvider } from "@neon/realtime-react";

const client = createRealtimeClient({
  url: realtimeUrl, // NEON_REALTIME_URL; see "Install" in @neon/realtime
});

export function Root({ children }: { children: React.ReactNode }) {
  return <RealtimeProvider client={client}>{children}</RealtimeProvider>;
}
```

A route loader, Server Component, or parent obtains the sealed query from the
application backend. The hook deliberately does not fetch it:

```tsx
import type { SealedLiveQuery } from "@neon/realtime/client";
import { useLiveQuery } from "@neon/realtime-react";
import { useEffect } from "react";

interface Message {
  id: number;
  body: string;
}

interface MessagesProps {
  channelId: string;
  query: SealedLiveQuery<Message>;
  initialRows?: readonly Message[];
}

export function Messages(props: MessagesProps) {
  const { data, status, error, utils } = useLiveQuery(props.query, {
    initialData: props.initialRows,
    refreshQuery: () => sealMessages(props.channelId),
  });

  useEffect(() => utils.onUpdate((update) => {
    if (update.type === "changes") {
      console.debug("Applied transactions", update.batch.txids);
    }
  }), [utils]);

  if (error) return <p>{error.message}</p>;
  if (data === undefined) return <p>Loading…</p>;

  return (
    <>
      {status !== "live" && <p>Updating…</p>}
      <ul>
        {data.map((message) => <li key={message.id}>{message.body}</li>)}
      </ul>
    </>
  );
}
```

The hook returns `data`, `status`, and `error`, plus stable `utils` for
`getState()`, `getSnapshot()`, `awaitTxId()`, `awaitRows()`, `renew()`, and
lower-level event listeners. Register listeners in an effect. `utils` omits
`unsubscribe()` because React owns cleanup when the component unmounts or its
sealed query changes.

`data` preserves the server's ordered result sequence, including incremental
moves. Each publication and completed baseline backlog exposes one atomic
materialized snapshot. Upgrade the core and this adapter together to 0.2.0;
the core requires a server that accepts `neon.realtime.v2`.

The hook infers the row type from the sealed query. `initialData` and
`refreshQuery` must match it; they cannot remove selected columns or widen
their types to make incompatible inputs fit.

When `refreshQuery` is present, the integration starts refreshing when a third
of the capability's estimated lifetime or 10 seconds remain, whichever comes
first, and keeps retrying through capability expiry and transport outages. Existing
data remains available while `stale` indicates that a replacement capability
is being obtained and `connecting` indicates active resubscription or transport
recovery. Changing the sealed query starts a new logical query; changing only
the refresh callback does not.

### Server-rendered initial data

For SSR, execute the same query on the server and pass its decoded rows as
`initialData`. React renders them immediately with status `connecting`, and the
first authoritative live-query result reconciles any intervening changes.

`initialData` must match the sealed query's live row type and the client's
configured PostgreSQL parsers. HTTP serialization does not change that type:
for example, a query whose rows contain `created_at: Date` still produces `Date`
rows even if a JSON-aware RPC framework types the initial HTTP rows with
`created_at: string`.

Restore those values in application code before calling the hook:

```tsx
// A typed API response: query produces Date rows, initialData has JSON strings.
const initialData = payload.initialData.map((row) => ({
  ...row,
  created_at: new Date(row.created_at),
}));

const { data } = useLiveQuery(payload.query, { initialData });
// data: readonly { id: number; created_at: Date }[] | undefined
```

In this example, passing the serialized rows directly is a type error. No
explicit row annotation or cast is needed for the conversion above. If your
transport already restores dates, pass its rows directly.

Convert before the first render that consumes the rows, not in an effect.
The server render and the browser's initial hydration render must receive
equivalent decoded values. Converting only on the server is insufficient if
the data is subsequently serialized to JSON again. The hook does not perform
this conversion; use your application's serializer or decoder.

### Optimistic mutations

React's `useOptimistic()` can overlay application-defined changes while
Realtime remains the authoritative source. Keep the optimistic Action pending
until the subscription has applied the mutation's PostgreSQL transaction:

```tsx
import { startTransition, useOptimistic } from "react";

const { data = [], utils } = useLiveQuery(sealedQuery, {
  refreshQuery: sealTodos,
});
const [optimisticTodos, setOptimisticTodo] = useOptimistic(
  data,
  (todos, update: { id: string; completed: boolean }) =>
    todos.map((todo) =>
      todo.id === update.id
        ? { ...todo, completed: update.completed }
        : todo,
    ),
);

function setCompleted(id: string, completed: boolean) {
  startTransition(async () => {
    setOptimisticTodo({ id, completed });
    const { txid } = await updateTodo(id, { completed });
    try {
      await utils.awaitTxId(txid, 10_000);
    } catch (error) {
      // The todo is saved. The list shows its previous value until the live
      // update arrives.
      console.warn("Todo saved, but its live update has not arrived", error);
    }
  });
}
```

Express optimistic changes as desired values rather than relative operations
such as `toggle`. This makes them safe when React rebases a still-pending Action
over newer authoritative rows. `awaitTxId()` also handles the race where the
live batch arrives before the mutation response.

`awaitTxId()` does not determine whether a transaction committed, so pass only
the ID of a transaction known to have committed. Without a timeout, the wait
has no limit.

When the mutation endpoint does not return a transaction ID, `awaitRows()` can
keep the optimistic Action pending until the complete materialized result
matches the desired state. Call it in place of `awaitTxId()` in the example
above, inside the same `try`, because it also rejects when the time is up:

```tsx
await utils.awaitRows(
  (rows) =>
    rows.some(
      (todo) => todo.id === id && todo.completed === completed,
    ),
  10_000,
);
```

The current snapshot is checked first, so include a unique version, timestamp,
or mutation identifier when the predicate must confirm one particular
mutation. Otherwise pre-existing or unrelated data can satisfy it. The timeout
is optional; without one, the promise waits until the rows match or the
subscription closes or enters a terminal error.

## API

- `RealtimeProvider` supplies one existing `RealtimeClient` to descendant
  hooks. It does not fetch sealed queries or own the client's lifetime.
- `useLiveQuery(query, options)` owns one materialized subscription and
  cleans it up when the component unmounts or the sealed query changes.
- `useRealtimeClient()` returns the provider's `RealtimeClient`, to pass to
  `realtimeCollectionOptions()` from `@neon/realtime-tanstack` or to call
  `subscribe()` directly. Subscriptions opened that way are not owned by
  React.
- `UseLiveQueryOptions`, `UseLiveQueryResult`, and `UseLiveQueryUtils` are
  exported for reusable component and framework typings.
