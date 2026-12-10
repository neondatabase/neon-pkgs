---
"neon": patch
---

`neon psql` and `neon inspect db` connect again to servers whose TLS certificate is signed with SHA-384 or SHA-512, including current Neon endpoints. They failed with `insecure connection: secure channel data mismatch` because SCRAM channel binding always hashed the server certificate with SHA-256.
