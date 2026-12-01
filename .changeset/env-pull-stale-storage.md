---
"neon": patch
"@neon/config-runtime": patch
---

`neon env pull` and the pull in `link` / `checkout` now remove `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, and `AWS_ENDPOINT_URL_S3` when they hold another branch's Neon Object Storage credentials and the pulled branch lists no buckets, and print a warning with the bucket list's HTTP status and request id. Previously they stayed in the file and pointed the app at the other branch's buckets. `pullConfig` reports that failed bucket read as `bucketsUnavailable`.
