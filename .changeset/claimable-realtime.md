---
"neon": minor
---

`neon claim create --service realtime` and `preview.realtime` in `neon.ts` now provision Neon Realtime on an unclaimed project, including `allowedOrigins`, and `neon env pull` and `neon deploy` handle Realtime there. `env pull` writes `NEON_REALTIME_URL` and `NEON_REALTIME_SECRET`. Realtime is available in aws-us-east-2, aws-us-east-1, aws-eu-central-1, and aws-ap-southeast-1.
