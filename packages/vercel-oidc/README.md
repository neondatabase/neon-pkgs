# @neon/vercel-oidc

Server-side helpers for Vercel Marketplace resource tokens. No management API
key or long-lived Neon secret is needed. This is separate from `@neon/sdk`,
which wraps Neon's management REST API.

```ts
import { getVercelOidcToken } from "@vercel/oidc";
import { createVercelResourceTokenProvider } from "@neon/vercel-oidc";
import { createNeon } from "@neon/ai-sdk-provider";

const getToken = createVercelResourceTokenProvider({
  getDeploymentToken: getVercelOidcToken,
});
const neon = createNeon({ getToken });
```

`NEON_VERCEL_RESOURCE_ID` must contain the Vercel Marketplace store ID (`store_...`).
Where Neon's automatic Marketplace resource-ID publication is enabled, the
integration supplies this setting. If it is not present yet, set it manually from
the resource's Vercel dashboard URL. This is a non-secret application setting,
separate from the Neon project ID in `NEON_PROJECT_ID`.
The helper reads it automatically when `resourceId` is omitted, and throws at
provider creation if neither is configured or the selected ID is blank. Pass
`resourceId: "store_..."` explicitly to override the environment setting, for
example when using multiple resources. The selected ID is fixed for that provider.

Your app supplies Vercel's maintained deployment-identity callback. The helper
exchanges that identity with Vercel for a Neon resource token, reuses it until
shortly before expiry, and shares concurrent refreshes. Failed refreshes are
retried on the next call; expired tokens are never returned as a fallback.
Create one provider per resource and deployment identity, at module scope.
Do not share a provider across users, resources or security contexts.
Both helpers limit token-callback waits to ten seconds. A stalled callback fails
the shared refresh so the next call can retry; a late result is discarded. HTTP
exchange requests have their own ten-second timeout.

Use only on application servers. Never expose these bearer tokens in browser
code, logs, or environment variables captured at build time. Backend OIDC
support must be enabled for the target Neon service before using it.

## Object Storage with the AWS S3 SDK

```ts
import { S3Client } from "@aws-sdk/client-s3";
import { createNeonS3CredentialProvider } from "@neon/vercel-oidc/s3";

const endpoint = process.env.AWS_ENDPOINT_URL_S3!;
const credentials = createNeonS3CredentialProvider({ endpoint, getToken });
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

The provider exchanges a resource token with the branch's Neon Storage endpoint
for short-lived S3 credentials. It caches them in memory, shares concurrent
refreshes, and returns the expiration to the AWS SDK. The SDK may call the provider
on each operation because these credentials live for at most five minutes; the
provider's cache avoids repeated exchanges and refreshes before expiry.
Existing S3 operations and signing remain unchanged. The exchange's standard HTTP
`Date` header is required to anchor refresh timing, so custom fetch implementations
must preserve it. Differences between the application and Storage clocks do not
extend cached credential use.
Credentials grant access to the token's exact branch. Use a separate provider
for each branch endpoint. This requires the corresponding Neon Storage OIDC
exchange to be enabled. No credentials are written to Marketplace secrets.
The exchange issues a Neon SigV4 key pair with an expiry, not AWS STS credentials;
its response does not include an AWS session token.

Vercel must enable resource-token minting for both the integration and the
calling Vercel team, and the resource must support OIDC and be connected to the
calling project/environment. Vercel returns `404` when its minting rollout gates
are disabled. See the [official integration example](https://github.com/vercel/example-marketplace-integration#marketplace-resource-tokens-oidc)
for the provider prerequisites.
