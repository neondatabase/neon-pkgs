# @neon/object-storage

## 0.2.0

### Minor Changes

- 584fc64: Add a server-side Neon Storage credential provider that exchanges a caller-supplied short-lived resource token for expiring AWS-compatible S3 credentials, with caching and concurrent refresh deduplication. Vercel Marketplace apps can supply getIntegrationToken("neon") from @vercel/integrations.
