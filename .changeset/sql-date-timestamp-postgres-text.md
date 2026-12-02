---
"@neon/tools": patch
---

SQL tools return `date` and `timestamp` (without time zone) values, and arrays of them, as the text Postgres sends, such as `"2026-11-25"` and `"2026-11-25 10:00:00.123456"`. Before, they were ISO strings built in the host's time zone: `"2026-11-25T00:00:00.000Z"` on a UTC host and `"2026-11-25T08:00:00.000Z"` in America/Los_Angeles. `timestamptz` values are unchanged.
