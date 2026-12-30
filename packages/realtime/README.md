# @neon/realtime

Experimental typed Realtime SDK for sealing live queries on an application
backend and consuming them from browser applications. The backend turns a
parameterized query into a short-lived encrypted bearer capability. The
browser presents that capability over a multiplexed WebSocket and receives an
authoritative result followed by atomic change batches.

> **Status:** Realtime is experimental. Its APIs and wire protocol may change
> before a stable release.

## Install

```bash
npm install @neon/realtime
```

> **Requirements:** Node.js >= 20.19 for backend sealing. You also need a
> PostgreSQL database connected to a compatible Realtime endpoint, a server-only
> Realtime secret, and the Realtime endpoint URL.

On Neon, `neon env pull --service realtime` writes the endpoint URL and the
secret to your env file as `NEON_REALTIME_URL` and `NEON_REALTIME_SECRET`. The
URL is the `https://` address of your branch's Realtime endpoint, the same value
that Neon Functions, the Console's Realtime page, and the Realtime API give you.
The Console also lets you copy the secret. See the
[Realtime quickstart](https://neon.com/docs/realtime/quickstart).

`createRealtime` and `createRealtimeClient` accept the URL as `https://` or
`wss://` and connect over `wss://`. In `@neon/realtime` 0.3.0 and earlier, an
`https://` URL leaves the client in `connecting` in Chrome before 125, Firefox
before 124, and Safari before 17.3. Upgrade, or change the scheme to `wss://`.

The URL isn't secret, so browser code can read it from a public variable your
bundler exposes, such as `VITE_NEON_REALTIME_URL` in Vite or
`NEXT_PUBLIC_NEON_REALTIME_URL` in Next.js. The browser examples below call it
`realtimeUrl`. Keep the secret on the server.

The package depends on `base64-js` and `postgres-array`, so browser code needs a
bundler to resolve them. Import browser and backend code from their dedicated
entry points so server secrets cannot enter a browser bundle:

```ts
import { createRealtimeClient } from "@neon/realtime/client";
import { createRealtime } from "@neon/realtime/server";
```

| Entry point | Purpose |
| --- | --- |
| `@neon/realtime/server` | Seal raw SQL or adapter-native queries on an application backend. |
| `@neon/realtime/client` | Subscribe from a browser and consume materialized or raw changes. |
| `@neon/realtime` | Convenience export of both surfaces; React Native resolves this entry point to the client surface only. Prefer the dedicated entry points in application code. |

## Seal a query on the backend

An authenticated application endpoint constructs the exact query its caller
may observe and returns the resulting sealed query:

```ts
import { createRealtime, rawSql } from "@neon/realtime/server";

interface Message {
  id: number;
  body: string;
}

const realtime = createRealtime({
  secret: process.env.NEON_REALTIME_SECRET!,
  db: "neondb", // must match the database in your DATABASE_URL; the SDK does not read it
});

app.post("/api/messages/live", async (request, response) => {
  const user = await requireUser(request);
  const channelId = await channelVisibleTo(user, request.body.channelId);
  const query = rawSql<Message>(
    "select id, body from messages where channel_id = $1",
    [channelId],
  );

  const sealedQuery = await realtime.seal({ query });
  response.json(sealedQuery);
});
```

`seal()` performs local Web Crypto work and makes no network request. The
application remains responsible for authentication, input validation, access
checks, and putting every trusted caller-specific restriction into the query.
Anyone holding the returned capability can subscribe to that exact query until
it expires.

By default, subscription errors use safe client-facing messages. During local
development, pass `debugMode: true` to `createRealtime()` to include full
database diagnostics in errors returned by the Realtime endpoint. Detailed
errors can expose schema, table, and column names, so never enable this for
untrusted clients in production. When PostgreSQL supplies a SQLSTATE, it is
available as `error.sqlState` on the subscription error.

`db` is embedded in each encrypted capability. The first capability accepted
on a browser client binds its WebSocket to that database; later subscriptions
on that client must target the same database.

### Parent definitions and subset grants

A server-only query handle captures a prepared parent definition and seals
fresh parent or subset grants from it:

```ts
const query = realtime.query(rawSql<Message>(
  "SELECT id, body FROM messages WHERE channel_id = $1",
  [channelId],
));
const sealedQuery = await query.seal();
const sealedSubset = await query.sealSubset(rawSql(
  "SELECT * FROM __parent WHERE id > $1 ORDER BY id LIMIT $2",
  [afterId, 50],
));
```

`query.seal()` is equivalent to the existing `realtime.seal({ query })` form.
The handle stays on the application backend; both sealed values are JSON data.
Each call issues fresh credentials for the captured definition.

A subset selects the parent's full output from the reserved `__parent` relation,
with optional filtering, ordering, limit and offset. Its placeholders start at
`$1` independently of the parent's. A grant is bound to that exact parent;
the service validates the subset's structure when it is read. Sealing does not
parse or authorize the subset SQL: the backend independently rejects reads
outside `__parent`, even if the application server sealed them. Put row access
restrictions in the parent because an on-demand subscription receives its
complete change stream, including changes to unloaded rows. Subset grants
cannot subscribe to or renew a parent query.

Subset reads use PostgreSQL's native security-barrier semantics. Application
code must make the authorized parent's own functions, casts and computed outputs
safe under downstream filtering. A leakproof subset predicate over a computed
output can cause PostgreSQL to evaluate that computation before the parent's
access filter. Parent computations must not disclose unauthorized values through
errors or side effects under such plans. The barrier restricts leaky expressions
introduced by the subset; it adds no stronger containment for parent computations
and does not prevent all timing or query-plan inference.

The official [Drizzle](../realtime-drizzle#subset-queries) and
[Kysely](../realtime-kysely#subset-queries) adapters also support native subset
callbacks and a typed `query.source` relation. Their fields are inferred from
the concrete parent's selected output. Existing custom adapters need only
`prepare()` for concrete subset queries; native callback construction is an
optional adapter capability.

### Shared sealing endpoints

The optional `createQueryHandler` helper lets one application endpoint seal
the parent and subsets. Authenticate the request and construct the authorized
parent before dispatching its body:

```ts
import { createQueryHandler, rawSql } from "@neon/realtime/server";

export async function POST(request: Request) {
  const user = await requireUser(request);
  const query = realtime.query(messagesFor(user));
  const handle = createQueryHandler(query, {
    async sealSubset(input: PageDemand) {
      const { afterId, limit } = parsePageDemand(input);
      const subsetQuery = afterId === null
        ? rawSql("SELECT * FROM __parent ORDER BY id LIMIT $1", [limit])
        : rawSql(
            "SELECT * FROM __parent WHERE id > $1 ORDER BY id LIMIT $2",
            [afterId, limit],
          );
      return [await query.sealSubset(subsetQuery)];
    },
  });
  return Response.json(await handle(await request.json()));
}

interface PageDemand { afterId: number | null; limit: number }
```

`requireUser`, `messagesFor` and `parsePageDemand` are application functions.
Treat demand as untrusted: `parsePageDemand` must validate it and enforce any
application limits. The callback's type annotation describes the RPC input;
it does not validate network data. Integration-specific subset sealers can
provide this validation and query construction instead.
`afterId: null` requests the first page without a continuation predicate;
a numeric `afterId` requests rows after that ID.

The handler validates the outer envelope and returns sealed data:

| Request body | Operation |
| --- | --- |
| `{ type: "query" }` | `query.seal()` |
| `{ type: "subset", demand }` | Configured `sealSubset(demand)` |

Demand belongs to the application or integration; the envelope does not
prescribe its schema. Subset sealing returns a `NonEmptyArray<SealedSubset<Row>>`.
`createQueryHandler(query)` also works for parent-only endpoints; subset
requests then throw `QueryRequestError` with code `SUBSETS_NOT_SUPPORTED`.
Invalid envelopes use `INVALID_QUERY_REQUEST`. Framework-independent handlers
leave response creation, status codes and application errors to your endpoint.

On the client, `createQuerySealer` builds these envelopes and delegates requests
to your transport callback. It performs no HTTP requests itself:

```ts
import { createQuerySealer } from "@neon/realtime/client";

const sealer = createQuerySealer<Message, PageDemand>(async (body, { signal }) => {
  const response = await fetch("/api/messages/live", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${await getAccessToken()}`,
    },
    body: JSON.stringify(body),
    signal,
  });
  if (!response.ok) throw new Error("Could not seal request");
  return response.json();
});

const sealedQuery = await sealer.seal(); // { type: "query" }
const subsets = await sealer.sealSubset({
  demand: { afterId: 42, limit: 50 },
}); // { type: "subset", demand: ... }

const subscription = client.subscribe(sealedQuery, { sealer });
subscription.autoRenew();
```

`getAccessToken` is application code and can obtain fresh authentication for
every request. Cancellation is passed separately from the body. Both helpers
are optional: custom endpoints, separate callbacks and framework server
functions remain supported. Subset grants authorize reads; sealing alone
does not load rows.

### Hono RPC

`@neon/realtime/hono` adapts the same handler to a typed Hono route. Its factory
runs for each request, giving authentication and parent construction access
to the framework context:

```ts
import { Hono } from "hono";
import { honoQueryHandler } from "@neon/realtime/hono";

const app = new Hono().post("/api/messages/live", honoQueryHandler(async (c) => {
  const user = await requireUser(c);
  const query = realtime.query(messagesFor(user));
  return createQueryHandler(query, { sealSubset: messageSubsetSealer(query) });
}));
export type AppType = typeof app;
```

`messageSubsetSealer` is an application or integration helper that validates
demand and returns sealed subsets. Its expected input type becomes the RPC
request type. For typed Hono context variables, annotate the factory's
argument with your application's `Context<AppEnv>`.

The client can use its usual authenticated Hono RPC client. Both row and
demand types are inferred, including live-row fields such as `Date`:

```ts
import type { InferRequestType } from "hono/client";

type SealRequest = InferRequestType<typeof api.api.messages.live.$post>["json"];
const sealer = createQuerySealer(async (body: SealRequest, { signal }) => {
  const response = await api.api.messages.live.$post(
    { json: body }, { init: { signal } },
  );
  if (!response.ok) throw new Error("Could not seal request");
  return response.json();
});
```

The Hono adapter turns malformed JSON, invalid envelopes and unsupported
subset requests into typed 400 responses. Authentication, application policy
and sealing errors go to the application's normal Hono error handler.
Hono is an optional peer used only by this entry point; the core helpers
work with Fetch handlers, Express and other transports without it.

### Raw SQL parameters

Bare strings, numbers, booleans, bigints, and `null` are sent in PostgreSQL text
format with type OID `0`, allowing PostgreSQL to infer their types from SQL
context. Use `pgParam` when a JavaScript value does not identify one PostgreSQL
encoding:

```ts
import { pgParam, rawSql } from "@neon/realtime/server";

const query = rawSql<Message>(
  `select id, body
     from messages
    where sent_at >= $1
      and metadata @> $2
      and labels && $3`,
  [
    pgParam.timestamptz(since),
    pgParam.jsonb({ visible: true }),
    pgParam.array("text", ["important", "unread"]),
  ],
);
```

The wrappers cover `date`, `timestamp`, `timestamptz`, `json`, `jsonb`,
`bytea`, and PostgreSQL arrays. `pgParam.text(type, encodedValue)` accepts any
other value already in PostgreSQL text format. Known built-in types use their
stable OID; database-specific types use OID `0` and must be resolvable from the
query context or an explicit SQL cast.

For typed Drizzle queries, install `@neon/realtime-drizzle` and configure its
adapter when creating the backend SDK.

For typed Kysely queries, install `@neon/realtime-kysely` and configure its
adapter in the same way.

Custom `RealtimeAdapter` implementations may set `querySource: "custom"`.
Official adapters identify their fixed query-builder family automatically.
Realtime records only this bounded category; it does not accept arbitrary
adapter names or versions.

## Subscribe directly from a trusted environment

A trusted, long-lived process can let the SDK hide capability issuance and
renewal. Add the same endpoint URL that `createRealtimeClient()` takes, then
pass a concrete query directly to `subscribe()`:

```ts
const realtime = createRealtime({
  secret: process.env.NEON_REALTIME_SECRET!,
  db: "neondb", // must match the database in your DATABASE_URL; the SDK does not read it
  url: process.env.NEON_REALTIME_URL!,
  logLevel: "warn",
});

const subscription = await realtime.subscribe(
  rawSql<Message>("select id, body from messages"),
);

const stop = subscription.onChange(({ data, status, error }) => {
  // The same subscription API returned by createRealtimeClient().
});

stop();
subscription.unsubscribe(); // Stop this query.
realtime.close(); // Stop every query and close the shared WebSocket.
```

Use `{ materialize: false }` as the second argument to consume complete rows and
incremental changes. Direct subscriptions share one lazily opened client,
prepare the query once, and mint replacement capabilities automatically.
`subscribe()` resolves after the initial capability is minted; use the
subscription lifecycle to know when its first authoritative result is live.

During an outage, the logical subscription becomes `connecting` while retaining
its latest materialized rows. The SDK keeps minting current capabilities and
reconnecting with backoff. If the capability expires, the subscription is
`stale` while awaiting its replacement, then becomes `connecting` while recovery
creates a new wire subscription behind the same public object. It returns to
`live` after receiving a fresh authoritative result.

This mode holds the Realtime secret and can seal arbitrary queries. Use
it only in trusted runtimes, never in browser code. Direct subscriptions use
the optional `ws` peer dependency so stalled close handshakes can be terminated.
Install `ws` in applications that call `createRealtime()`; browser and
low-level client applications do not need it.

`createRealtime({ url, parsers })` accepts the same OID overrides as the
low-level client for trusted direct-subscription results.
It also accepts the client-side `logLevel` and `logger` options described
below. These diagnostics are independent from any server-side option that
controls how much error detail the proxy may disclose.

## Subscribe in the browser

Fetch the sealed query from the application backend and pass it to one shared
client:

```ts
import { createRealtimeClient } from "@neon/realtime/client";

const response = await fetch("/api/messages/live", { method: "POST" });
if (!response.ok) throw new Error("Could not start live messages");

const sealedQuery = await response.json();
const client = createRealtimeClient({
  url: realtimeUrl,
});
const subscription = client.subscribe(sealedQuery);

const stop = subscription.onChange(({ data, status, error }) => {
  if (error) showError(error);
  else if (data) renderMessages(data, status);
});

// Later:
stop();
subscription.unsubscribe();
client.close();
```

The client opens one WebSocket lazily and multiplexes subscriptions. Lifecycle
states are `connecting`, `live`, `stale`, `error`, and `closed`. During
initial connection, reconnection, or resubscription, existing materialized data
remains available with status `connecting`. `stale` specifically means that the
capability has expired and the client is waiting for a replacement. Supply
`sealer.seal` and call `autoRenew()` to obtain replacements automatically, or
call `renew()` yourself. Recoverable connection failures retry with capped jittered
backoff until the connection recovers or the client is closed.

### Connect while the query is sealed

The WebSocket opens at the first subscription, so a page that fetches its
sealed query first waits for that request and then for the handshake. Call
`preconnect()` as soon as you know the URL, and both happen at the same time:

```ts
const client = createRealtimeClient({ url: realtimeUrl });
client.preconnect(); // Opens the WebSocket now.

const response = await fetch("/api/messages/live", { method: "POST" });
const subscription = client.subscribe(await response.json());
```

The first subscription uses that socket. If nothing subscribes within 15
seconds, the socket closes again. A socket that fails before then isn't
retried; the first subscription connects as usual. `preconnect()` does nothing
while a subscription is active or after `close()`.

### Seal the initial query automatically

When you have a sealer, pass subscription options directly instead of fetching
a sealed query first:

```ts
const subscription = client.subscribe({ sealer });
subscription.autoRenew();

// The same form supports eager raw and on-demand subscriptions.
const raw = client.subscribe({ sealer, materialize: false });
const onDemand = client.subscribe({ sealer, mode: "on-demand" });
```

This requires `sealer.seal`. The subscription is returned immediately with
status `connecting`; it calls `sealer.seal({ signal })` before opening its wire
subscription. Rows are inferred from that callback's sealed-query return type.
Materialized subscriptions can still supply typed `initialData` while sealing.

Initial sealing failures set status `error` with code `QUERY_SEAL_FAILED` and
notify the usual subscription listeners. Subset reads and manual renewals
requested before sealing completes wait for it. Unsubscribing or closing the
client aborts the sealing request and rejects waiting operations, even if the
application transport ignores cancellation. `autoRenew()` can be called
immediately; it schedules renewal once the first query is sealed.

The existing `client.subscribe(sealedQuery, options)` form remains useful for
queries supplied by server rendering or an earlier application request.

### React Native WebSocket origins

React Native's WebSocket implementation sends an `Origin` header derived from
the Realtime endpoint. If the branch restricts Realtime to browser origins,
provide a custom WebSocket factory that sends one of those allowed origins:

```ts
const client = createRealtimeClient({
  url: realtimeUrl,
  webSocketFactory: (url, protocols) =>
    new WebSocket(url, protocols, {
      headers: { origin: "https://app.example.com" },
    }),
});
```

The third constructor argument is a React Native extension and is unavailable
in browsers. An origin allowlist is a browser security boundary; native clients
can choose their own header value, so do not treat it as native-app
authentication.

Some subscription errors also retry automatically:

- `backend_overloaded` (`subscribe_rejected` or `subscription_error`): the
  service instance is shedding load or is full. The response carries
  `retry_after_ms`, the time until it admits that database again.
- `subscribe_rejected` with `backend_unavailable` or `resource_exhausted` (a
  service limit on this connection or process), and `subscription_error` with
  `upstream_cancelled`.

After `backend_overloaded`, the service may also close a connection that has no
other subscriptions, so the client can reconnect to another instance. The
client reconnects on its own backoff and resubscribes once the hint has passed.

Only the affected subscription is retried, using the current socket and latest
sealed query; other subscriptions keep receiving updates. Its last complete
result remains available with status `connecting`. Re-admission uses a fresh
request and live ID and installs a new baseline.

A retry with a hint never runs before it. With the hint `h` (at least 100 ms),
the SDK waits a random time in `[h, max(h, min(2h, cap))]`, which spreads
clients across the service's ramp-up. `cap` is 30 seconds. Hints support the full
unsigned 32-bit millisecond range. Without a hint, retries use equal-jitter
delays that start at 0.5–1 second, grow exponentially, and cap at 30–60 seconds.

All retries of a subscription share one recovery episode: hint-paced retries
count toward the attempt and elapsed-time bounds but do not grow the
exponential delay. Admission rejections, brief re-admissions, and socket
reconnects do not reset the episode. It resets after a complete baseline
remains live for 30 seconds. Unsubscribing or closing the client cancels
pending retries.

### Row type inference

`client.subscribe()` infers the live row type from the sealed query. Preloaded
`initialData` must match that type; it cannot remove selected columns or widen
their types to make an incompatible value fit.

### Client diagnostics

Client diagnostics are silent by default. Set `logLevel` to write structured
entries to the matching `console` method in browsers or Node.js:

```ts
const client = createRealtimeClient({
  url: realtimeUrl,
  logLevel: "warn",
});
```

Server-issued client warnings are an intentional exception: each distinct
warning is written once to `console.error`, regardless of `logLevel` or
`logger`. This keeps urgent compatibility notices visible in browser developer
tools without interrupting the connection or active subscriptions.

The levels are cumulative:

| Level | Includes |
| --- | --- |
| `silent` | No structured diagnostics; this is the default |
| `error` | Terminal connection, subscription, decoding, and refresh failures |
| `warn` | Errors plus recoverable outages, expiry, refresh-callback failures, and renewal failures |
| `info` | Warnings plus connection, subscription, and renewal milestones |
| `debug` | All entries, including retry scheduling, heartbeats, baseline syncs, publications, and state transitions |

Each entry has a stable `event` name:

| Minimum level | Events |
| --- | --- |
| `error` | `connection_failed`, `connection_reconnect_exhausted`, `subscription_failed`, `subscription_row_decoding_failed`, `query_refresh_stopped` |
| `warn` | `connection_lost`, `query_expired`, `query_refresh_callback_failed`, `subscription_renewal_failed`, `subscription_listener_failed` |
| `info` | `connection_ready`, `connection_recovered`, `subscription_live`, `subscription_renewed`, `client_closed` |
| `debug` | `connection_attempt_started`, `connection_reconnect_scheduled`, `connection_stable`, `connection_heartbeat_ping_sent`, `connection_heartbeat_pong_received`, `connection_heartbeat_timeout`, `connection_publication_committed`, `subscription_started`, `subscription_admitted`, `subscription_renewal_started`, `subscription_resubscribed_before_expiry`, `subscription_unsubscribed`, `subscription_state_changed`, `subscription_baseline_sync_started`, `subscription_baseline_sync_completed`, `subscription_reset_required`, `subscription_retry_scheduled`, `query_refresh_scheduled`, `query_refresh_callback_started`, `query_refresh_callback_succeeded` |

`subscription_retry_scheduled` includes the server `code`, the one-based
`attempt` within the recovery episode, and the next `delayMs`, so repeated
admission rejections remain visible while a subscription stays `connecting`.

Supply `logger` to route the same structured entries into an application
logger. `logLevel` still controls which entries it receives:

```ts
import type { RealtimeLogEntry } from "@neon/realtime/client";

const client = createRealtimeClient({
  url: realtimeUrl,
  logLevel: "info",
  logger: (entry: RealtimeLogEntry) => {
    appLogger[entry.level]({ ...entry });
  },
});
```

Entries are delivered from a microtask after the state transition that emitted
them, and logger failures are ignored, so observability cannot re-enter or
interrupt stream delivery. SDK-produced metadata uses client-local opaque
subscription IDs and does not include sealed capabilities, SQL, parameters,
rows, cell values, raw wire messages, or endpoint URLs. An entry's `error` may
retain an error reported by the proxy or thrown by application or runtime code,
so route it according to the application's normal error-logging policy. React
and TanStack DB refresh callbacks automatically reuse the diagnostics
configured on their shared client.

### PostgreSQL result values

The client includes browser-safe parsers that follow the familiar
node-postgres and Neon Serverless defaults:

| PostgreSQL type | JavaScript value |
| --- | --- |
| `bool` | `boolean` |
| `int2`, `int4`, `oid`, `float4`, `float8` | `number` |
| `int8`, `numeric` | `string` |
| `json`, `jsonb` | Parsed JSON value |
| `date`, `timestamp`, `timestamptz` | `Date` |
| `time`, `timetz` | `string` |
| `bytea` | `Uint8Array` |
| Text, UUID, network, unsupported, and unknown types | PostgreSQL text |

Built-in PostgreSQL arrays using the standard comma delimiter are parsed
recursively with the corresponding element parser. Arrays with another type
delimiter, such as `box[]`, remain PostgreSQL text. SQL `NULL` bypasses parsers
and remains JavaScript `null`.
`date` and zone-less `timestamp` use the runtime's local timezone, as
node-postgres does; `timestamptz` represents its absolute instant. PostgreSQL
microseconds are truncated to JavaScript milliseconds.

Override a parser by OID when the application uses a different representation:

```ts
import {
  createRealtimeClient,
  pgTypeOids,
} from "@neon/realtime/client";

const customTypeOid = 90_000;
const client = createRealtimeClient({
  url: realtimeUrl,
  parsers: {
    [pgTypeOids.int8]: (value) => BigInt(value),
    [customTypeOid]: (value: string) => parseCustomType(value),
  },
});
```

Known OIDs are contextually typed: OID `17` (`pgTypeOids.bytea`) receives
`Uint8Array`, while other built-in OIDs receive PostgreSQL text. Annotate an
arbitrary custom OID parser's input as `string`. The client snapshots the
configuration, so later object mutation has no effect. A scalar override also
applies inside its known array type.

`nodePostgresParsers` exposes the core preset and is already active by default.
Spread `postgresJsParsers` into `parsers` to match PostgreSQL.js where it
differs within the supported set. `@neon/realtime-drizzle/client` similarly exports
`drizzleParsers` without importing the Drizzle runtime.

Missing parsers deliberately return exact PostgreSQL text without warning.
Malformed built-in values or an application parser that throws move only the
affected subscription to non-retryable `parser_error`; other subscriptions on
the WebSocket continue. The error identifies the result column and OID, omits
the value, and preserves the parser's original error as `cause`.

Parser configuration is runtime-only; it does not rewrite the `Row` type in a
`SealedLiveQuery<Row>`. Keep adapter-inferred or explicitly declared
row types consistent with the selected parser preset and overrides.

### Automatic renewal

With `@neon/realtime` 0.2.4 or later, supply an application function that
obtains another sealed query, then opt in to automatic renewal:

```ts
const subscription = client.subscribe(sealedQuery, {
  sealer: {
    seal: async ({ signal } = {}) => {
      const response = await fetch("/api/messages/live", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ channelId }),
        signal,
      });
      if (!response.ok) throw new Error("Could not renew live messages");
      return response.json();
    },
  },
});
const stopRenewing = subscription.autoRenew();
```

Your callback owns authentication, transport, and error handling. The SDK calls
it when a third of the capability's estimated lifetime or 10 seconds remain,
whichever comes first, and retries temporary failures every second,
including through expiry and transport outages. Keep the callback to a few
seconds; see below for what a slow one costs. Raw subscriptions support the
same options. Supplying the callback alone does not start renewal.

`autoRenew()` returns a function that stops automatic renewal without closing
the subscription. Repeated calls share one scheduler. `unsubscribe()` and
`client.close()` stop it too, abort pending sealing requests, and ignore late
responses even when a callback does not support cancellation. Invalid sealed
queries or a different query fingerprint stop automatic renewal and surface a
`QUERY_REFRESH_FAILED` error while retaining the rows.

Manual `subscription.renew(replacement)` remains available and updates the
next automatic renewal time after acceptance. The replacement must represent
the same exact query. When no automatic renewal is running, an expired
subscription stays `stale` until you renew it. Renewing an expired subscription
moves it to `connecting` and opens a new wire subscription behind the same
object; its next complete result replaces the retained rows and returns it to
`live`.

Realtime ends a subscription exactly when its capability expires, and closes
the whole connection if a `renew` or unsubscribe for it arrives afterwards. To
make that rare, the SDK addresses a subscription with `renew` or unsubscribe
only while it estimates that the capability Realtime holds has at least
5 seconds left. Closer to expiry, for example after a sleeping device or a
hidden tab delayed the refresh, or a refresh callback took many seconds to
resolve, `renew()` opens a new subscription with the replacement instead. The
subscription shows `connecting` until the new subscription's first result,
which raw listeners receive as a new `rows` update. Unsubscribing that close to
expiry leaves Realtime to end the old subscription when its capability expires.
A device clock that runs ahead of Realtime's by most of a capability's lifetime
makes every capability, the replacement too, look close to expiry. If the
held capability carries `issuedAt` and its lifetime since it arrived still
leaves time, the SDK then sends `renew` as usual instead of opening a new
subscription on every refresh. Without `issuedAt` it can't tell a clock running
ahead from a capability that is really about to expire, so it resubscribes.

The estimate uses the device's clocks and takes the smallest of three:
`expiresAt` against the wall clock now; `expiresAt` against the wall clock when
the client received the capability, less the monotonic time since, so setting
the clock back does not extend it; and the lifetime `expiresAt - issuedAt`, less
the monotonic time since receipt. Return the sealed query to the browser as a
whole object, so that `issuedAt` arrives with it. It keeps a freshly issued
capability on a device whose clock is behind the server's from making the SDK
act late; it cannot help a capability that was already old when received.

"When the client received the capability" depends on how it arrives. For
automatic renewal (`autoRenew()`, or `refreshQuery` in the React and TanStack DB
integrations), it is when the SDK started the refresh call, so a slow callback
is counted. A manual `subscription.renew(replacement)` is timed from the
`renew()` call, because the SDK can't know when your app obtained the
replacement. If your app spends several seconds fetching it, use automatic
renewal instead, or a late renew can cost one reconnect.

The 5 seconds are one shared headroom for both the estimate's error and the
time a frame takes to reach Realtime, so a late frame is still possible when
the two together exceed it, for example the server's clock 4 seconds ahead
plus 3 seconds of delivery. That includes slow delivery, a device clock behind
the server's with a capability that was already old, and the issuing server's
clock differing from Realtime's. An unsubscribe can also cross Realtime ending
the subscription for another reason.

When Realtime still closes the connection with `protocol_error` while a
`renew` or unsubscribe the client sent is unanswered, the client treats it as a
late frame: it reconnects once and resubscribes every active subscription with
its newest capability, including a replacement whose `renew` arrived late; that
renewal settles when the new subscription is admitted. Until then the
subscriptions show `connecting`. That retry is used up until Realtime accepts
a `renew` or unsubscribe again (`renewed` or `unsubscribed`). A
`protocol_error` with no such frame in flight, or a second one before Realtime
has accepted one, is treated as a real protocol fault and ends the connection.
Realtime can also answer a `renew` by ending the subscription with
`authorization_expired`. The client can't tell that from an expiry that crossed
the `renew`, so it keeps counting the `renew` as unanswered. One later protocol
fault on that connection then costs a reconnect before the next one ends it.

After a mutation returns its PostgreSQL transaction ID, use `awaitTxId()` to
wait until that transaction has been applied to this subscription:

```ts
const { txid } = await updateMessage(messageId, { body: "Updated" });
try {
  await subscription.awaitTxId(txid, 10_000);
} catch (error) {
  // The message is saved. Only this subscription has not received it yet.
  console.warn("Message saved, but its live update has not arrived", error);
}
```

The subscription remembers recently applied transaction IDs, so this is safe
when the live batch arrives before the mutation response. An optional timeout
in milliseconds can bound the wait. Without one, the promise remains pending
until the transaction arrives or the subscription closes.

`awaitTxId()` does not determine whether a transaction committed, so pass only
the ID of a transaction known to have committed.

Materialized subscriptions can instead wait for their complete rows to satisfy
an application predicate:

```ts
await subscription.awaitRows(
  (rows) =>
    rows.some(
      (message) =>
        message.id === messageId && message.body === "Updated",
    ),
  10_000,
);
```

`awaitRows()` checks the current snapshot before listening for later changes,
waits indefinitely when its optional timeout is omitted, and rejects if the
subscription closes or enters a terminal error. Use a unique version,
timestamp, or mutation identifier in the predicate when it must confirm a
specific mutation; pre-existing or unrelated rows can otherwise satisfy it.
Raw subscriptions do not expose `awaitRows()` because they do not retain the
complete result.

### Raw subscriptions

The default subscription materializes query rows. Integrations that own their
state can consume a single ordered stream of complete rows and incremental
changes instead:

```ts
const raw = client.subscribe(sealedQuery, { materialize: false });

raw.onUpdate((update) => {
  if (update.type === "rows") {
    replaceAll(update.rows);
  } else {
    applyCommittedChanges(update.changes);
    for (const txid of update.batch.txids) confirmMutation(txid);
  }
});
```

Every raw row and change has an opaque `rowId`. Do not interpret it as a primary
key or retain it after a `rows` update replaces the complete result. Transaction
IDs are decimal strings so 64-bit values remain exact in JavaScript.

For ordered queries, materialized subscriptions preserve the server sequence.
An upsert replaces an existing row without moving it. A `move` change contains
`rowId` and `afterRowId`: remove that row from its current position and insert it
immediately after its predecessor, or at the head when `afterRowId` is `null`.
Apply contents first, then moves in their received order. Both identities must
exist after applying contents. A moved predecessor is placed earlier in the
batch. Every ordered patch entrant must have its own move, including a new tail
row. Moves carry no row payload.

Raw consumers must handle all three `LiveQueryChange` variants explicitly:

```ts
for (const change of update.changes) {
  switch (change.type) {
    case "upsert": upsertRow(change.rowId, change.row); break;
    case "remove": removeRow(change.rowId); break;
    case "move": moveRow(change.rowId, change.afterRowId); break;
  }
}
```

Raw updates contain complete committed batches, with public transport fragments
reassembled. Stage and validate an entire batch before exposing its result.
The core checks framing and program structure for raw consumers; it does not
retain a second result to check move rows, predecessors, or entrant placement.
An adapter preserving sequence owns those stateful checks after it has a
baseline. Core materialized subscriptions validate Move programs against prior
membership before installing any target, including while replaying the baseline
backlog. A content-only batch does not reveal whether its query is ordered, so
the core retains unordered keyed semantics for those batches. Application
callback side effects are outside SDK rollback; callbacks across independent
adapters are not a transaction.

### On-demand subscriptions

Use `mode: "on-demand"` when your application or integration owns the loaded
rows and fetches them as needed. Admission starts the complete authorized
parent change stream without downloading its initial result:

```ts
const subscription = client.subscribe(sealedQuery, { mode: "on-demand" });

subscription.onUpdate((update) => {
  if (update.type === "reset") {
    clearRowsAndLoadedSubsets();
    return;
  }
  applyCommittedChanges(update.changes);
});

const { subsetId, snapshot } = await subscription.readSubset(sealedSubset, {
  signal: controller.signal,
});
// snapshot: { rowCount, lastRow }
```

Aborting rejects the local read and discards its result; it does not cancel the
backend query. The SDK consumes that read's terminal response before sending the
next read for the same subscription. Subsets use the existing worker lifecycle
and PostgreSQL `statement_timeout`, which may be disabled; there is no separate
subset deadline. Live changes buffered during an active subset read have no
separate count or byte cap, as with baseline and partial-refresh buffering.
Cancellation immediately flushes that live backlog; waiting for the read's wire
terminal does not continue buffering on its behalf. A shared backlog-budget
policy is separate work. Parent reset, unsubscribe and disconnect retain their cleanup
behavior.

Local abort does not free the backend read slot. Later SDK reads for that
subscription stay queued until the original read ends. In particular, with
`statement_timeout` disabled, stalled SQL can keep them waiting indefinitely;
there is no end-to-end deadline for queueing or delivery either.

To recover a stalled read, unsubscribe and create a replacement subscription:

```ts
subscription.unsubscribe();
const replacement = client.subscribe(sealedQuery, { mode: "on-demand" });
```

Reattach update listeners and automatic renewal as needed, clear the old
subscription's cached rows and loaded-subset coverage, and load the required
subsets again. The replacement starts a new subscription; it does not resume
the abandoned read.

`sealedSubset` comes from the server's `query.sealSubset(...)`, optionally
through a shared sealing endpoint. Sealing and loading remain separate:
`readSubset` accepts an already sealed subset. Parent queries must be
incremental unordered collections without top-level ordering, limit or offset;
subset reads can add those clauses. The service checks eligibility and exact
parent authorization. All parent changes arrive, including changes to unloaded
rows, so row access restrictions must be in the parent.

On-demand implies `materialize: false`, which may be omitted. TypeScript and
runtime validation reject SDK materialization and `initialData` in this mode.
`onUpdate` contains only `changes` and `reset`; changes contain only upserts and
removals. It never contains `rows` or moves, including after a reset.

A successful read delivers one additive changes batch. Apply all its changes
atomically: original subset upserts are followed by buffered newer changes.
Absence from a subset does not remove a previously cached row. `batch.source`
is `"subset"` for this batch, with its fresh `batch.subsetId`, and `"stream"`
for ordinary changes. `batch.txids` is empty for a snapshot-only read and can
include transactions incorporated from the stream. `awaitTxId()` still confirms
writes independently of subset completion.

The read promise resolves after synchronous listener delivery, including for
an empty subset; asynchronous listener work is independent. `snapshot.rowCount`
and `snapshot.lastRow` describe the original SQL result before live replay.
SQL result order is preserved for that summary, so deterministic subset
ordering supplies a continuation row without a client comparator. An empty
result has count zero and last row null. Unordered subset reads have no
deterministic continuation boundary.

Concurrent calls queue independently on each subscription. Cancellation rejects
only that read and retains streamed changes; a failed read leaves the parent
live. A reset or lost stream continuity invalidates outstanding reads and emits
`reset`. Clear cached rows and loaded-subset bookkeeping, then reacquire needed
subsets. Closing the subscription also rejects pending reads. Grants can be
reused until expiry, including after renewing the same parent; each execution
gets a fresh subset ID and snapshot.

Parent renewal uses the same `sealer: { seal }` and `autoRenew()` methods as eager
subscriptions. The raw subscription does not interpret application demand or
maintain loaded membership. The default `mode: "eager"` keeps the existing
initial-result behavior.

### Paginated subscriptions

`subscribePaginated` owns a raw on-demand subscription and accumulates one
ordered, live range. It loads its first page when you call `loadNextPage()`:

```ts
const paginated = client.subscribePaginated({
  pageSize: 50,
  ordering: {
    compare: (a, b) => a.id - b.id,
    createDemand: ({ after, limit }) => ({
      afterId: after?.id ?? null,
      limit,
    }),
  },
  sealer, // The shared-endpoint sealer above accepts afterId: number | null.
});

const stopObserving = paginated.onChange((snapshot) => {
  renderRows(snapshot.data);
  renderLoading(snapshot.isLoadingNextPage, snapshot.nextPageError);
});
await paginated.loadNextPage();
const stopRenewing = paginated.autoRenew();

// Later:
stopObserving();
stopRenewing();
paginated.unsubscribe();
```

This example requires numeric, non-null, unique `id` output values. Its backend
seals `SELECT * FROM __parent WHERE id > ... ORDER BY id LIMIT ...`, omitting
the predicate for the first page. `renderRows` and `renderLoading` are
application code. The sealer may use `createQuerySealer`, a typed RPC route,
a server function or any application transport.

With this form, `sealer.seal` is required and supplies the initial parent query.
The subscription returns immediately in `connecting`; the first page waits for
initial sealing and uses the same cancellation/error lifecycle as `subscribe`.
Row types are inferred from `sealer.seal`. You can call `autoRenew()` immediately.
If a sealed query is already available, use
`client.subscribePaginated(sealedQuery, options)`; that form requires only
`sealer.sealSubset` unless automatic renewal is enabled.

`ordering.compare` and the sealed SQL must implement the same deterministic
total order, including a unique tie-breaker. All comparison fields must be in
the parent's output. `createDemand` receives the saved original boundary row
and requested limit. The saved row survives its own deletion or reordering;
it comes from the subset summary before newer live changes are applied.
Multiple sealed grants must describe disjoint parts of the same logical page.

`getSnapshot()` returns a stable snapshot with ordered `data: readonly Row[]`,
`status`, `error`, `isLoadingNextPage`, `hasNextPage`, and `nextPageError`. Data
starts empty and `hasNextPage` starts unknown. Concurrent `loadNextPage()`
calls share one load. It resolves after materialization and synchronous
listener delivery, independently of asynchronous work started by listeners.
A failed page preserves the previously loaded range and its live changes;
the next call retries from the same boundary.

Live changes can insert, remove or reorder rows inside the loaded range, which
may shrink. A short original page proves the end: the collection is then
complete, and subsequent inserts anywhere in the parent remain live. Changes
before the first page are discarded. Reset clears loaded rows and the saved
position, cancels pending loads and returns `hasNextPage` to unknown; call
`loadNextPage()` again to reacquire data.

`sealer.sealSubset` is required. Supplying `sealer.seal` also exposes
`autoRenew()`, which delegates to the underlying subscription's controller.
Manual `renew()` and `awaitTxId()` remain available; transaction confirmation
waits for any held page changes to become visible. The wrapper subscribes to
all authorized parent changes. Page size controls loading, and loading is
forward-only. Automatic refill, arbitrary page access, eviction and
infinite-scroll triggers belong in higher layers.

### Declarative pagination ordering

Use the optional helpers when the comparison fits the supported PostgreSQL types:

```ts
import { createPaginationOrdering } from "@neon/realtime/client";

const paginated = client.subscribePaginated({
  pageSize: 50,
  ordering: createPaginationOrdering([
    { column: "priority", direction: "desc", nulls: "last" },
    { column: "id" },
  ]),
  sealer,
});
```

The parent's row type, inferred from `sealer.seal`, checks the column names, including aliases and
named computed outputs. Direction defaults to ascending; nulls default to last
for ascending and first for descending. Include a unique tie-breaker. The helper
produces the same comparison and demand callbacks as the custom API.

The complete ordering must be unique over the parent's result rows; otherwise
pagination may skip rows tied at a page boundary. The helper cannot infer
uniqueness from result-column metadata, so the application must ensure it.

On the application backend, pair its generated demand with the server helper:

```ts
import { createPaginationSubsetSealer, createQueryHandler } from "@neon/realtime/server";

const sealSubset = createPaginationSubsetSealer(query, {
  validate(demand) {
    if (demand.limit > 100) throw new Error("Requested limit exceeds 100");
  },
});
const handle = createQueryHandler(query, { sealSubset });
```

Authentication and transport remain application-owned. The optional policy
hook receives validated demand; it can be asynchronous and rejects by throwing.
The helper always preserves all parent output columns and binds cursor values
as parameters.

The client's `pageSize` is a requested size, not a server-enforced maximum.
The helper has no default maximum; use `validate` to enforce the application's
limit when sealing, as in the example above.

The initial supported ordering types are PostgreSQL `bool`, `int2`, `int4`,
`text`, `varchar` and `uuid`, using default result decoding. Text keys use
explicit `C` collation, matched locally by Unicode code-point order. UUIDs use
native PostgreSQL UUID ordering, matched locally by the lexical order of their
canonical lowercase strings; UUID columns are not converted to text. The
pagination wrapper waits for the parent’s existing admission metadata before
constructing the first demand. It checks the actual output OIDs, codecs and
active parsers, then automatically adds supported type mappings to the demand;
aliases and computed fields need no duplicate schema. Re-admission checks the
new metadata again. `getColumns()` on the subscription exposes the same immutable
result metadata for inspection, without loading parent rows.

The application forwards that demand through its existing transport. The server
helper validates its untrusted mappings and boundary values, then emits ordinary
parameterized subset SQL, including explicit UUID cursor casts and C collation
for text keys. Native UUID comparisons allow PostgreSQL's security barrier to
push down leakproof UUID predicates without a UUID-to-text conversion. The
barrier and the rest of the query still determine the final plan. The Realtime
engine has no pagination-specific interpretation; generic subset authorization
and validation still apply. The optional `validate` hook can further restrict ordering or limits.
The type tags are caller-supplied mappings, not a schema attestation. The helper
checks the supported mappings and boundary values without fetching the parent's
schema. Altered tags may cause cast errors or different ordering within the
authorized parent, but cannot widen that parent. Forward the wrapper's
metadata-derived demand unchanged to retain its comparison contract.
Other types, locale rules and custom result parsers use custom `compare` and
`createDemand` callbacks with matching subset SQL. Custom callbacks own those
semantics. Normal Realtime row encoding and decoding are unchanged.

### Partial refreshes

Most changes reach a live query as exact row patches. When the server can't
patch part of a result exactly, it recomputes just that part instead of the
whole result: it marks the affected rows as pending, re-runs the query for
them, and sends their new contents. Applications don't see this machinery,
and no API changes.

While a refresh is pending, the query keeps showing its last complete result,
and its status stays `live`. Changes committed in the meantime wait with the
refresh and become visible together when it lands, in one update, followed by
any later changes as their own updates. `awaitTxId()` resolves for a
transaction only once the result that includes it is visible. A full
replacement of the result behaves the same way, as it always has.

Raw subscriptions receive a landed refresh as an ordinary `changes` update,
never as a `rows` replacement. Each update is atomic: apply it as a whole. Rows
can exchange contents within one update, as when a refresh renumbers rows, so a
consumer that keys rows by their contents (for example a collection keyed by an
ID column) must check its keys against the update's final state rather than
change by change. For an unordered result, a refresh removes every row it
replaces before upserting the new contents, so even a change-by-change consumer
never sees one key held by two rows. For an ordered result, a refresh removes
only the rows that leave, upserts the rest, and moves each refreshed row into
place.

For SSR, pass server-executed rows as `initialData` when subscribing. They are
available immediately with status `connecting` until the first authoritative
result. Realtime does not transform those rows: the application is responsible
for making their JavaScript representation match the configured live parsers.
The core defaults align with node-postgres and Neon Serverless for built-in
types, while the optional presets cover common driver and ORM differences.
Framework date serialization and server/browser timezone alignment remain
application concerns.

The sealed query's inferred row type describes the **live, decoded rows**, even
when a JSON-aware RPC framework such as Hono or tRPC transforms the types of
actual HTTP response data. If a typed API response contains a query producing
`{ id: number; created_at: Date }` and initial rows serialized as JSON, restore
the date strings before subscribing:

```ts
// payload.query retains its Date row type; payload.initialData contains strings.
const initialData = payload.initialData.map((row) => ({
  ...row,
  created_at: new Date(row.created_at),
}));
const subscription = client.subscribe(payload.query, { initialData });
// subscription.getSnapshot().data: readonly { id: number; created_at: Date }[] | undefined
```

In this example, passing the unconverted `payload.initialData` is a type error.
No conversion is necessary when the application's serializer already restores
`Date` values. Realtime does not provide an HTTP/SSR deserializer or infer row
types from untyped JSON; preserve the typed sealed query through your
application's API boundary.

## Integrations and examples

- [`@neon/realtime-react`](../realtime-react) provides `RealtimeProvider` and
  `useLiveQuery()`.
- [`@neon/realtime-tanstack`](../realtime-tanstack) synchronizes a query into a TanStack
  DB collection.
- [`@neon/realtime-drizzle`](../realtime-drizzle) prepares typed Drizzle PostgreSQL
  selects.
- [`@neon/realtime-kysely`](../realtime-kysely) prepares typed Kysely PostgreSQL
  selects.

Treat sealed queries as bearer credentials: deliver them over HTTPS and keep
them out of URLs, logs, and persistent browser storage. Never expose
`NEON_REALTIME_SECRET` to browser code.

## Upgrading to 0.2

Upgrade `@neon/realtime` and the official adapters together to 0.2.0. The new
adapter peer range is `^0.2.0`; older adapters accept only 0.1.x. Custom raw
consumers must implement the move variant before upgrading.

Existing `subscribe()` and React `useLiveQuery()` calls keep the same signatures.
Core materialized subscriptions and React handle ordered moves automatically.
Custom raw consumers should follow the complete-batch staging and validation
requirements above. TanStack collections retain unordered keyed semantics;
their local queries must establish any desired order.

The 0.2 SDK requests `neon.realtime.v3`, including on reconnect, so it needs an
endpoint that serves protocol v3. Protocol v3 is protocol v2 plus partial
refreshes. A custom WebSocket server used in tests must send a `scope` on every `baseline_sync_start`, which is
`{ "kind": "all" }` for a full baseline. Protocols v1 and v2 remain available
for previously released clients. There is no client-side protocol fallback,
subscription opt-in, or mode acknowledgment.

## Upgrading for on-demand sync

This SDK requests `neon.realtime.v4` for both eager and on-demand subscriptions,
including on reconnect. Deploy a compatible proxy before releasing or upgrading
the SDK. Protocol v4 adds explicit subscription mode and finite subset reads;
it retains eager baselines and partial refreshes. Existing clients continue
using their original protocol versions. There is no fallback that could turn
an on-demand subscription into an eager download. Custom WebSocket test servers
must accept v4 and implement its framing.

`RealtimeClient` also gains the required `subscribePaginated` method. Custom
implementations and typed test doubles must implement it. Clients constructed
with `createRealtimeClient()` already provide the method.

## Pagination conformance tests

The default `test:ci` suite stays offline. To execute generated pagination SQL
against a disposable PostgreSQL container, with Docker running:

```sh
pnpm --filter @neon/realtime build
pnpm --filter @neon/realtime test:conformance
```

The suite consumes `fixtures/pagination-conformance.json`, generates SQL through
`createPaginationSubsetSealer`, and compares PostgreSQL results with both the
fixture's expected IDs and the client comparator. It covers all supported scalar
types, directions, null placements, tied keys, aliases, computed outputs and
mixed multi-column ordering. CI runs PostgreSQL 18 and 19 beta 1; set
`REALTIME_CONFORMANCE_PG_IMAGE` to select the container image locally.

After an intentional ordering-contract change, regenerate the fixture from the
built SDK with `node packages/realtime/scripts/generate-pagination-conformance.mjs`.

## Protocol schemas

The package exports the active protocol and decoded capability schemas at
`@neon/realtime/schema/realtime-protocol.schema.json` (currently protocol v4) and
`@neon/realtime/schema/realtime-query-capability.schema.json` (currently capability
v2). Their filenames stay stable across revisions; `$id` and `title` retain each
contract's version.

Existing versioned exports continue to resolve to their original contracts.
Protocol v1, protocol v2, protocol v3 and capability v1 resolve to frozen legacy snapshots;
the protocol v2 snapshot keeps the bytes that export always had. The versioned
protocol v4 and capability v2 exports alias the active contracts.
See the [schema maintenance notes](schema/README.md) for generation, legacy
removal and downstream synchronization.

### Result-column metadata

Every subscription, including `mode: "on-demand"`, exposes `subscription.getColumns()`. It returns an immutable array of result fields (`name`, `type_oid`, `typmod`, `codec`) from the existing admission message, including aliases and computed output names. This describes result columns, not the database schema; it requires no row download or extra request.

The result is `undefined` before admission, during reconnect or expired-query re-admission, and after failure/closure. It is available by the `live` state transition. A reset that retains the same admission retains the metadata; a new admission supplies a fresh snapshot.
