---
"@neon/realtime": patch
---

A renewal can no longer arrive after its subscription's capability has expired, which made Realtime close the whole connection with `protocol_error`. Refreshes now start when a third of the capability's lifetime remains (at least 10 seconds before expiry). Within 5 seconds of expiry, or after a sleeping device or hidden tab delayed the refresh past it, `renew()` opens a new subscription with the replacement instead of renewing, and unsubscribing lets the server end the subscription at expiry instead of sending `unsubscribe`. Remaining lifetime is measured on the device's own clocks from the new `issuedAt` field of sealed queries, so a device clock that disagrees with the server's no longer delays renewal. In browsers, a refresh that fell due while the page was hidden runs as soon as the page is visible again.
