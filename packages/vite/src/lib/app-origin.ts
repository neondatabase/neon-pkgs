import { type Config, resolveConfig } from "@neon/config";
import { NEON_ENV_VAR_KEYS } from "@neon-internals/env-core/env";
import { functionBaseUrl } from "@neon-internals/env-core/function-base-url";
import { parseDomain } from "parse-domain";
import { assertDomainFacts } from "./domain-facts.js";
import { FRONTEND_FUNCTION } from "./project.js";

export interface AppOriginOptions {
	/**
	 * The branch to deploy to, with everything that `neon.ts` chooses domains by. Pass
	 * `undefined` for a parent or an expiration that the branch does not have. One that is left
	 * out is not known, which throws when the domains can depend on it.
	 */
	branch: {
		id: string;
		name: string;
		isDefault: boolean;
		isProtected: boolean;
		parentId?: string | undefined;
		expiresAt?: string | undefined;
	};
	/** The origin of the frontend, from `APP_ORIGIN`. Default: where `web` is. */
	origin?: string;
}

/**
 * Returns the origin that the pages of the app are on, for `APP_ORIGIN` of the Functions. With
 * a Function `web`, that is its custom domain or its URL. Browsers send the session cookie of
 * `api` only from a page on the same site, so this throws when their custom domains are on
 * different sites.
 */
export function resolveAppOrigin(
	config: Config,
	{ branch, origin }: AppOriginOptions,
): string {
	if (origin !== undefined && !isOrigin(origin)) {
		throw new Error(
			`APP_ORIGIN is ${JSON.stringify(origin)}. It has to be a scheme and host without a path, such as https://app.example.com.`,
		);
	}
	const { parentId, expiresAt, ...facts } = branch;
	const target = {
		...facts,
		exists: true,
		...(parentId && { parentId }),
		...(expiresAt && { expiresAt }),
	};
	const { preview } = resolveConfig(config, target);
	const functions = preview?.functions ?? [];
	const web = functions.find(({ slug }) => slug === FRONTEND_FUNCTION);
	const api = functions.find(({ slug }) => slug === "api");
	if (!web) {
		if (origin !== undefined) return origin;
		throw new Error(
			"The option `origin` (APP_ORIGIN) is missing. It is the origin of the frontend, such as https://app.example.com.",
		);
	}

	assertDomainFacts(
		config,
		[target],
		(["parentId", "expiresAt"] as const).filter(
			(fact) => !(fact in branch),
		),
		"`resolveAppOrigin`",
		(facts) =>
			`Pass ${facts} in \`branch\`, as \`undefined\` when the branch has none.`,
	);
	const domains = web.customDomains ?? [];
	const { id: ID, functionHostSuffix: SUFFIX } = NEON_ENV_VAR_KEYS.branch;
	const [first, ...others] = domains.map((domain) => `https://${domain}`);
	const origins =
		first === undefined
			? [
					functionBaseUrl(FRONTEND_FUNCTION, {
						[ID]: branch.id,
						[SUFFIX]: process.env[SUFFIX],
					}),
				]
			: [first, ...others];
	const chosen = origin ?? origins[0] ?? "";

	const problems: string[] = [];
	if (!origins.includes(chosen)) {
		problems.push(
			`APP_ORIGIN is ${chosen}, but "web" is on ${origins.join(" and ")}. Remove APP_ORIGIN, or make them the same.`,
		);
	}
	const apiDomain = api?.customDomains?.[0];
	if (api && domains.length > 0 && apiDomain === undefined) {
		problems.push(
			`"web" has a custom domain and "api" has none. Give "api" one on the same site, such as example.com and api.example.com.`,
		);
	}
	const other =
		apiDomain &&
		domains.find((domain) => siteOf(domain) !== siteOf(apiDomain));
	if (other) {
		problems.push(
			`"web" is on ${other} and "api" is on ${apiDomain}, which are different sites. Give them domains of one site in neon.ts, such as example.com and api.example.com.`,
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

/** The part of a host that someone registered, by the public suffix list. */
function siteOf(hostname: string): string {
	const parsed = parseDomain(hostname);
	return parsed.type === "LISTED" && parsed.domain !== undefined
		? [parsed.domain, ...parsed.topLevelDomains].join(".")
		: hostname;
}
