# @neon/durable-streams

## 0.0.2

### Patch Changes

- Updated dependencies
- Updated dependencies [30ea75e]
- Updated dependencies [7223bc9]
  - @neon/realtime@0.2.3

## 0.0.1

### Patch Changes

- bdc4e50: Add an embeddable Durable Streams server with transactional appends, producer deduplication, verified object range replay, Realtime live delivery, forks, durable subscriptions, and explicit maintenance and recovery APIs.

  Use the Realtime SDK’s `db` option name and the standard `NEON_REALTIME_URL` / `NEON_REALTIME_SECRET` environment variables in Function wiring.

  Optimize abandoned outbox cleanup with a creation-time index and one subscription check per selected tenant, using the existing primary key for stream-local lookups instead of maintaining a duplicate index.
