---
"@neon/config-runtime": minor
"neon": minor
---

Function archives may now be up to 256 MiB compressed, 1 GiB uncompressed and 262,144 files, the size and file-count limits Neon Functions accepts. Before uploading, the Neon CLI and `@neon/config-runtime` refused an archive over 10 MiB compressed, 64 MiB uncompressed or 4,096 files when it was packaged from a directory (`--no-bundle` or `bundler: "none"`), included staged native packages, or came from an inline bundler. `DEFAULT_ARCHIVE_LIMITS` has the new values, and an archive of 65,535 files or more is written as ZIP64, which the service requires above 65,535. `neon functions deploy` also gives the upload up to 12 minutes instead of 60 seconds, so a large archive is no longer cut off on a slower connection.
