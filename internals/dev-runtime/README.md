# `@neon-internals/dev-runtime`

Runs one bundled Function behind a Node HTTP server, as the deployed runtime does. `neon dev`
and `@neon/vite` start it in a process per Function.

| File | What |
| --- | --- |
| `runtime.ts` | `createRuntimeServer` loads a module and returns a server that is not listening yet, plus the rules that find its `fetch` and `upgrade` handlers |
| `websocket.ts` | The WebSocket handshake and the bridge that `upgradeWebSocket()` from `@neon/functions` uses |

Which port or socket to listen on is up to the consumer. `packages/cli/src/dev/runtime.ts` holds
the port rules of `neon dev`.

It is private and bundled into each consumer, for the same reasons and with the same extensionless
subpath imports as [`@neon-internals/cli-core`](../cli-core/README.md).

## Rules

- **`@hono/node-server` is the only dependency.** Both consumers have it in their `dependencies`,
  because it stays a runtime import in their `dist`.
- The unit tests live in `packages/cli/src/dev`.
