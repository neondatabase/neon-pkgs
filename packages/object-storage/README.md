# @neon/object-storage

Server-side helpers for Neon Storage. `createNeonS3CredentialProvider` exchanges a
short-lived resource token for expiring S3 credentials and plugs into the normal
AWS SDK credential provider API. It has no AWS or Vercel SDK dependency; the
application supplies its token callback.

## Vercel Marketplace with the AWS S3 SDK

Vercel's maintained `@vercel/integrations` helper discovers the linked Neon
resource and handles resource-token acquisition, caching, and refresh. Pass a
callback so it is called when credentials need refreshing:

```ts
import { S3Client } from "@aws-sdk/client-s3";
import { getIntegrationToken } from "@vercel/integrations";
import { createNeonS3CredentialProvider } from "@neon/object-storage";

const endpoint = process.env.AWS_ENDPOINT_URL_S3!;
const credentials = createNeonS3CredentialProvider({
  endpoint,
  getToken: () => getIntegrationToken("neon"),
});
const s3 = new S3Client({
  endpoint,
  region: process.env.AWS_REGION,
  credentials,
  forcePathStyle: true,
});
```

The endpoint must come from trusted application configuration for the intended
Neon Storage branch. The helper sends the resource bearer token to that origin;
HTTPS and redirect rejection do not establish that it belongs to Neon. Do not
derive it from request input or reuse an endpoint for another storage service.

The adapter accepts a token callback rather than depending on Vercel. The current
Neon Storage exchange supports Vercel Marketplace resource tokens; this does not
imply support for arbitrary OIDC issuers. Backend OIDC support must be enabled,
and the resource must be connected to the calling Vercel project/environment.
Vercel must also enable resource-token minting for the integration and calling
team. See the [official integration example](https://github.com/vercel/example-marketplace-integration#marketplace-resource-tokens-oidc)
for the provider prerequisites.

## Credential lifetime and refresh

The provider caches credentials in memory, shares concurrent refreshes, and
returns the expiration to the AWS SDK. The SDK may call it on each operation
because credentials live for at most five minutes; the cache avoids repeated
exchanges and refreshes before expiry. Failed refreshes are retried on the next
call; expired credentials are never returned as a fallback.

Token-callback waits and HTTP exchange requests each have a ten-second timeout.
A stalled callback fails the shared refresh so a later call can retry; a late
result is discarded. The exchange's standard HTTP `Date` header is required to
anchor refresh timing, so custom fetch implementations must preserve it.
Differences between the application and Storage clocks do not extend cached
credential use.

Credentials grant access to the token's exact branch. Create one provider per
branch endpoint and security context; do not share it across users or resources.
The exchange issues a Neon SigV4 key pair with an expiry, not AWS STS credentials;
its response does not include an AWS session token. No credentials are written to
Marketplace environment variables.

Use only on application servers. Never expose resource tokens or S3 secret keys
in browser code, logs, or environment variables captured at build time. Existing
S3 operations and signing remain unchanged.
