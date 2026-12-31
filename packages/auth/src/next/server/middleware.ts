import { type NextRequest, NextResponse } from "next/server";
import type { NeonAuthMiddlewareConfig } from "@/server/config";
import {
	validateBasePath,
	validateCookieConfig,
	validatePublicRoutes,
} from "@/server/config";
import {
	DEFAULT_AUTH_SKIP_ROUTES,
	processAuthMiddleware,
} from "@/server/middleware";
import { AUTH_API_ROUTE } from "@/server/middleware/route-protection";

/**
 * A Next.js middleware to protect routes from unauthenticated requests and refresh the session if required.
 *
 * @param config - Required middleware configuration
 * @param config.baseUrl - Base URL of your Neon Auth instance
 * @param config.cookies - Cookie configuration
 * @param config.cookies.secret - Secret for signing session cookies (minimum 32 characters)
 * @param config.cookies.sessionDataTtl - Optional TTL for session cache in seconds (default: 300)
 * @param config.logger - Optional structured logger; omitted methods fall back to `console`
 * @param config.logLevel - Minimum log level; `'silent'` disables Neon Auth console output (default: `warn`)
 * @param config.log - Pre-resolved logging sink (set by {@link createNeonAuth})
 * @param config.loginUrl - The URL to redirect to when the user is not authenticated (default: '/auth/sign-in')
 * @param config.publicRoutes - Extra routes that skip authentication; see {@link NeonAuthMiddlewareConfig.publicRoutes}.
 * @param config.basePath - Path the auth route handler is mounted at (default: '/api/auth'); see {@link NeonAuthMiddlewareConfig.basePath}.
 * @returns A middleware function that can be used in the Next.js app.
 * @throws Error if `cookies.secret` is less than 32 characters, a `publicRoutes` entry is invalid (see {@link NeonAuthMiddlewareConfig.publicRoutes}), or `basePath` is invalid
 *
 * @example
 * ```ts
 * import { neonAuthMiddleware } from "@neon/auth/next"
 *
 * export default neonAuthMiddleware({
 *   baseUrl: process.env.NEON_AUTH_BASE_URL!,
 *   cookies: {
 *     secret: process.env.NEON_AUTH_COOKIE_SECRET!,
 *   },
 *   loginUrl: '/auth/sign-in',
 * });
 * ```
 */
export function neonAuthMiddleware(config: NeonAuthMiddlewareConfig) {
	const {
		baseUrl,
		cookies,
		loginUrl = "/auth/sign-in",
		publicRoutes = [],
		basePath = AUTH_API_ROUTE,
		log,
		logger,
		logLevel,
	} = config;

	validateCookieConfig(cookies);
	validatePublicRoutes(publicRoutes);
	validateBasePath(basePath);
	const skipRoutes = [
		basePath,
		...DEFAULT_AUTH_SKIP_ROUTES.filter((route) => route !== AUTH_API_ROUTE),
		...publicRoutes,
	];
	return async (request: NextRequest) => {
		const pathname = request.nextUrl.pathname;

		const result = await processAuthMiddleware({
			request,
			pathname,
			skipRoutes,
			loginUrl,
			baseUrl,
			cookieSecret: cookies.secret,
			sessionDataTtl: cookies.sessionDataTtl,
			domain: cookies.domain,
			sameSite: cookies.sameSite,
			basePath,
			log,
			logger,
			logLevel,
		});

		switch (result.action) {
			case "allow": {
				const headers = new Headers(request.headers);
				if (result.headers) {
					for (const [key, value] of Object.entries(result.headers)) {
						headers.set(key, value);
					}
				}

				const response = NextResponse.next({ request: { headers } });
				if (result.cookies) {
					for (const cookie of result.cookies) {
						response.headers.append("Set-Cookie", cookie);
					}
				}

				return response;
			}

			case "redirect_oauth": {
				const oauthHeaders = new Headers();
				for (const cookie of result.cookies)
					oauthHeaders.append("Set-Cookie", cookie);
				return NextResponse.redirect(result.redirectUrl, {
					headers: oauthHeaders,
				});
			}

			case "redirect_login": {
				// Clear stale cookies if present
				if (result.cookies && result.cookies.length > 0) {
					const loginHeaders = new Headers();
					for (const cookie of result.cookies)
						loginHeaders.append("Set-Cookie", cookie);
					return NextResponse.redirect(result.redirectUrl, {
						headers: loginHeaders,
					});
				}
				return NextResponse.redirect(result.redirectUrl);
			}
		}
	};
}
