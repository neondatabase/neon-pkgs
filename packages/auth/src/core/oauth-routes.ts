// Routes of the @better-auth/oauth-provider plugin. They are listed by name
// because a base URL can itself end in `/oauth2`, where any other path under
// it (`/oauth2/sign-out`, `/oauth2/get-session`) is a normal Better Auth route.
export const OAUTH2_ENDPOINTS = [
	"authorize",
	"token",
	"consent",
	"continue",
	"introspect",
	"revoke",
	"userinfo",
	"register",
	"end-session",
	"end-session/confirm",
	"create-client",
	"get-client",
	"get-clients",
	"update-client",
	"delete-client",
	"client/rotate-secret",
	"client/rotate-keys",
	"public-client",
	"public-client-prelogin",
	"get-consent",
	"get-consents",
	"update-consent",
	"delete-consent",
];

const OAUTH2_ENDPOINT_TAIL = new RegExp(
	`/oauth2/(?:${OAUTH2_ENDPOINTS.join("|")})/?$`,
);

/**
 * Whether the URL is one of the OAuth provider routes. Only the path tail is
 * matched, so an `oauth2` host, query string, or earlier path segment does not
 * count.
 */
export function isOAuth2EndpointUrl(url: string): boolean {
	return OAUTH2_ENDPOINT_TAIL.test(new URL(url, "http://localhost").pathname);
}
