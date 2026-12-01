---
"neon": patch
"@neon/config-runtime": patch
"@neon/config": patch
---

`neon env pull` and the pull in `link` / `checkout` now remove `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, and `AWS_ENDPOINT_URL_S3` when they hold another branch's Neon Object Storage credentials and the pulled branch lists no buckets, and print a warning that names the bucket list's response. Previously they stayed in the file and pointed the app at the other branch's buckets. `pullConfig` reports a failed bucket read it treats as "no buckets" as `bucketsUnavailable`, and the error `previewUnavailableError` returns keeps the Neon API message on `details.neonMessage`.
