---
"neon": patch
---

The embedded psql (used when no native `psql` is on `PATH`, or with `NEONCTL_PSQL_FALLBACK=1`) connects again to endpoints whose TLS certificate is signed with ECDSA SHA-384, such as Let's Encrypt's current ECDSA certificates. It failed with `insecure connection: secure channel data mismatch` because it always hashed the certificate with SHA-256 for SCRAM channel binding.
