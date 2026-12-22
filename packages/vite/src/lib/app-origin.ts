import { type Config, resolveConfig } from "@neon/config";
import { functionBaseUrl } from "@neon/env";
import { parseDomain } from "parse-domain";
import { FRONTEND_FUNCTION } from "./project.js";

export interface AppOriginOptions {
	/** The branch to deploy to. */
	branch: { id: string; name: string; isDefault: boolean };
	/** The origin of the frontend, from `APP_ORIGIN`. Default: the URL of `web`. */
	origin?: string;
	/** Default `console.warn`. */
	warn?: (message: string) => void;
}

/**
 * Returns the origin that the pages of the app are on, for `APP_ORIGIN` of the Functions.
 * Browsers send the session cookie of `api` only from a page on the same site, so on the
 * default branch this throws when the custom domains of `web` and `api` rule that out.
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
	const { preview } = resolveConfig(config, { ...branch, exists: true });
	const functions = preview?.functions ?? [];
	const web = functions.find(({ slug }) => slug === FRONTEND_FUNCTION);
	const api = functions.find(({ slug }) => slug === "api");
	const apiDomain = api?.customDomains?.[0];

	if (!web) {
		if (origin === undefined) {
			throw new Error(
				"The option `origin` (APP_ORIGIN) is missing. It is the origin of the frontend, such as https://app.example.com.",
			);
		}
		if (branch.isDefault && api && !isSameSite(origin, apiDomain)) {
			warn(
				`"api" has no custom domain on the site of ${origin}, so browsers do not send it the session cookie. Sign-in works only when that host forwards requests to "api".`,
			);
		}
		return origin;
	}

	if (!branch.isDefault && origin !== undefined) return origin;
	const domains = web.customDomains ?? [];
	const webOrigins = domains.map((domain) => `https://${domain}`);
	if (webOrigins.length === 0) {
		const variables = { ...process.env, NEON_BRANCH_ID: branch.id };
		webOrigins.push(functionBaseUrl(FRONTEND_FUNCTION, variables));
	}
	const chosen = origin ?? webOrigins[0] ?? "";
	if (!branch.isDefault) return chosen;

	const problems: string[] = [];
	if (!webOrigins.includes(chosen)) {
		problems.push(
			`APP_ORIGIN is ${chosen}, but "web" is on ${webOrigins.join(" and ")}. Remove APP_ORIGIN, or make them the same.`,
		);
	}
	if (api && domains.length > 0 && apiDomain === undefined) {
		problems.push(onlyOneDomain("web", "api"));
	} else if (api && domains.length === 0 && apiDomain !== undefined) {
		problems.push(onlyOneDomain("api", "web"));
	} else if (apiDomain !== undefined) {
		const other = domains.find(
			(domain) => !isSameSite(`https://${domain}`, apiDomain),
		);
		if (other !== undefined) {
			problems.push(
				`${other} and ${apiDomain} are different sites. Two domains such as example.com and api.example.com are one site.`,
			);
		}
	}
	if (problems.length > 0) {
		throw new Error(
			`Nobody could sign in, because browsers would not send the session cookie to "api" or it would refuse the page.\n${problems.map((problem) => `- ${problem}`).join("\n")}`,
		);
	}
	return chosen;
}

const onlyOneDomain = (has: string, lacks: string) =>
	`"${has}" has a custom domain and "${lacks}" has none, so they are different sites. Give both a custom domain, or neither.`;

const isOrigin = (value: string) =>
	URL.canParse(value) && new URL(value).origin === value;

/** Whether a page on `origin` and `https://<domain>` are one site to a browser. */
function isSameSite(origin: string, domain: string | undefined): boolean {
	if (domain === undefined) return false;
	const { hostname, protocol } = new URL(origin);
	return protocol === "https:" && siteOf(hostname) === siteOf(domain);
}

/** The part of a host that someone registered, by the public suffix list. */
function siteOf(host: string): string {
	// Lower case, and ASCII for an international name.
	const { hostname } = new URL(`https://${host}`);
	const parsed = parseDomain(hostname);
	return parsed.type === "LISTED" && parsed.domain !== undefined
		? [parsed.domain, ...parsed.topLevelDomains].join(".")
		: hostname;
}
