---
"@neon/realtime": minor
---

Start materialized, raw or on-demand subscriptions with `client.subscribe({ sealer, ...options })` without fetching the initial sealed query yourself. The subscription returns immediately while connecting, infers its rows from `sealer.seal`, and shares its normal error, cancellation and renewal lifecycle with initial sealing. Early subset reads and manual renewals wait for sealing to finish.
