---
"@neon/tools": patch
---

SQL tools now return `date` and `timestamp` (without time zone) values as the text Postgres sends, such as `"2026-11-25"` and `"2026-11-25 10:00:00.123456"`, instead of ISO strings shifted by the host machine's time zone (previously `"2026-11-25T08:00:00.000Z"` on a host in America/Los_Angeles). Arrays of these types change the same way. `timestamptz` values still come back as ISO strings.
