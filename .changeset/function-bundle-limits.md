---
"@neon/config-runtime": minor
"neon": minor
---

Function archives may now be up to 256 MiB compressed, 1 GiB uncompressed and 262,144 files, the limits Neon Functions accepts. The Neon CLI and `@neon/config-runtime` refused archives over 10 MiB compressed, 64 MiB uncompressed or 4,096 files before uploading them. `DEFAULT_ARCHIVE_LIMITS` has the new values. `neon functions deploy` also gives the upload up to 11 minutes instead of 60 seconds, so a large archive is no longer cut off on a slower connection.
