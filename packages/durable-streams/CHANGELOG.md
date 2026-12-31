# @neon/durable-streams

## 0.0.5

### Patch Changes

- 5910a30: Require `ws` 8.23.4 or later, which fixes five denial-of-service vulnerabilities.

## 0.0.4

### Patch Changes

- Updated dependencies [ec379e0]
  - @neon/realtime@0.3.1

## 0.0.3

### Patch Changes

- Updated dependencies [aaa2980]
- Updated dependencies [aaa2980]
- Updated dependencies [aaa2980]
- Updated dependencies [2a8cddc]
- Updated dependencies [aaa2980]
- Updated dependencies [aaa2980]
- Updated dependencies [84cb577]
- Updated dependencies [84cb577]
- Updated dependencies [27f64ff]
- Updated dependencies [080d984]
- Updated dependencies [aaa2980]
- Updated dependencies [1c71dec]
  - @neon/realtime@0.3.0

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
