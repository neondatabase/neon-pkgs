# @neon/verify

## 0.1.1

### Patch Changes

- 1775002: `race` says after half a second that the pool has too few connections, instead of waiting for `timeoutMs`. Before, Vitest could stop the test first and hide the reason.

## 0.1.0

### Minor Changes

- d5b78a4: First public version. Test helpers for any Postgres database that force a race, count statements, measure how long a migration blocks writes, and count the buffers a query reads.
