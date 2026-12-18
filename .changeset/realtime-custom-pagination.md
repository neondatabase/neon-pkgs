---
"@neon/realtime": minor
---

Add forward-only paginated subscriptions over the raw on-demand API. Supply
matching comparison and page-demand callbacks plus an application subset sealer,
then load the first or next page with `loadNextPage()`. Rows stay live within the
loaded range, and continuation uses the original snapshot boundary. The wrapper
shares subscription renewal and preserves existing rows when a page fails.
Pass `{ sealer, pageSize, ordering }` as the only argument to obtain the initial
sealed parent automatically, or supply an existing sealed parent separately.
Stop superseded listener deliveries when a callback starts a page load or closes
the subscription.

Compatibility: `RealtimeClient` now requires `subscribePaginated`. Custom client
implementations and typed test doubles must add this method. This pre-1.0 minor
release includes that interface extension alongside the protocol-v4 transition.

Preserve live updates to the loaded range when a refresh failure interrupts a later page, including updates released synchronously by cancellation, so manual renewal retains current rows.
