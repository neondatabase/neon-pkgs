import type { Config } from "@neon/config";
import { NEON_ENV_VAR_KEYS } from "@neon-internals/env-core/env";
import { functionUrls } from "@neon-internals/env-core/function-urls";
import { parseDomain } from "parse-domain";
import { FRONTEND_FUNCTION } from "./project.js";

export interface AppOriginOptions {
	/** The branch to deploy to. `neon.ts` can choose the domains by any of these. */
	branch: {
		id: string;
		name: string;
		isDefault: boolean;
		isProtected?: boolean;
		parentId?: string;
		expiresAt?: string;
	};
	/** The origin of the frontend, from `APP_ORIGIN`. Default: the URL of `web`. */
	origin?: string;
	/** Default `console.warn`. */
	warn?: (message: string) => void;
}

/**
 * Returns the origin that the pages of the app are on, for `APP_ORIGIN` of the Functions.
 * Browsers send the session cookie of `api` only from a page on the same site, so this throws
 * when `web` and `api` are on different sites. On a branch other than the default one, an
 * `origin` is returned as it is.
 */
export function resolveAppOrigin(
	config: Config,
	{ branch, origin, warn = console.warn }: AppOriginOptions,
): string {
	if (origin !== undefined && !isOrigin(origin)) {
		throw new Error(
			`APP_ORIGIN is ${JSON.stringify(origin)}. It has to be a scheme and host without a path, such as https://app.example.com.`,
		);
	}
	if (origin !== undefined && !branch.isDefault) return origin;

	const { parentId, expiresAt, ...facts } = branch;
	const { [FRONTEND_FUNCTION]: web, api: apiUrls } = functionUrls(config, {
		// A deploy leaves out what the branch does not have, and `neon.ts` can look for that.
		branch: {
			...facts,
			...(parentId !== undefined && { parentId }),
			...(expiresAt !== undefined && { expiresAt }),
		},
		hostSuffix: process.env[NEON_ENV_VAR_KEYS.branch.functionHostSuffix],
		unknown: [
			...(branch.isProtected === undefined
				? (["isProtected"] as const)
				: []),
			// Present without a value says that the branch has none.
			...(["parentId", "expiresAt"] as const).filter(
				(fact) => !(fact in branch),
			),
		],
		slugs: [FRONTEND_FUNCTION, "api"],
	});
	const api = apiUrls?.[0];

	if (!web) {
		if (origin === undefined) {
			throw new Error(
				"The option `origin` (APP_ORIGIN) is missing. It is the origin of the frontend, such as https://app.example.com.",
			);
		}
		if (api && !isSameSite(origin, api)) {
			warn(
				`"api" has no custom domain on the site of ${origin}, so browsers do not send it the session cookie. Sign-in works only when that host forwards requests to "api".`,
			);
		}
		return origin;
	}

	const chosen = origin ?? web[0];
	const problems: string[] = [];
	if (!web.includes(chosen)) {
		problems.push(
			`APP_ORIGIN is ${chosen}, but "web" is on ${web.join(" and ")}. Remove APP_ORIGIN, or make them the same.`,
		);
	}
	const other = api && web.find((url) => !isSameSite(url, api));
	if (other) {
		problems.push(
			`"web" is on ${other} and "api" is on ${api}, which are different sites. Give both a custom domain of one site in neon.ts, such as example.com and api.example.com, or neither.`,
		);
	}
	if (problems.length > 0) {
		throw new Error(
			`Nobody could sign in, because browsers would not send the session cookie to "api" or it would refuse the page.\n${problems.map((problem) => `- ${problem}`).join("\n")}`,
		);
	}
	return chosen;
}

const isOrigin = (value: string) =>
	URL.canParse(value) && new URL(value).origin === value;

/** Whether a browser takes a page on `origin` and `url` for one site. */
function isSameSite(origin: string, url: string): boolean {
	const [page, target] = [new URL(origin), new URL(url)];
	return (
		page.protocol === target.protocol &&
		siteOf(page.hostname) === siteOf(target.hostname)
	);
}

/** The part of a host that someone registered, by the public suffix list. */
function siteOf(hostname: string): string {
	const parsed = parseDomain(hostname);
	return parsed.type === "LISTED" && parsed.domain !== undefined
		? [parsed.domain, ...parsed.topLevelDomains].join(".")
		: hostname;
}
