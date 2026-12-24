import { type Config, resolveConfig } from "@neon/config";
import { NEON_ENV_VAR_KEYS } from "@neon-internals/env-core/env";
import { functionBaseUrl } from "@neon-internals/env-core/function-base-url";
import {
	branchIdentity,
	FRONTEND_FUNCTION,
	hasFrontend,
	type Project,
} from "./project.js";

/** What a page needs to know to call the Functions. */
export interface BrowserUrls {
	/** By slug. `/` is the origin of the page. */
	functions: Record<string, string>;
	/** The URL of `api` for a page on one of these origins. */
	apiByOrigin: Record<string, string>;
}

const { id: ID, functionHostSuffix: SUFFIX } = NEON_ENV_VAR_KEYS.branch;

/**
 * The URLs for a build. A Function other than `api` gets a token, which works from any site, so
 * its Neon URL is always right. `api` gets the session cookie, so it has to be on the site of
 * the page: next to the Function `web`, or on the origin of the page when another host serves it.
 */
export function buildUrls(
	project: Project,
	log: (message: string) => void,
): BrowserUrls {
	const slugs = project.functions
		.map(({ slug }) => slug)
		.filter((slug) => slug !== FRONTEND_FUNCTION);
	const isForwarded = (slug: string) =>
		slug === "api" && !hasFrontend(project);
	if (slugs.every(isForwarded)) {
		return {
			functions: Object.fromEntries(slugs.map((slug) => [slug, "/"])),
			apiByOrigin: {},
		};
	}

	const branch = readBranch(project);
	log(`[neon] The pages call the Functions of branch ${branch[ID]}.`);
	return {
		functions: Object.fromEntries(
			slugs.map((slug) => [
				slug,
				isForwarded(slug) ? "/" : functionBaseUrl(slug, branch),
			]),
		),
		apiByOrigin: hasFrontend(project)
			? customDomains(project.config, branch)
			: {},
	};
}

/**
 * Dotenv files decide when they name a branch, and have to agree with `.neon` and the
 * environment. Without them, as on a host, the environment decides. `.neon` does not, because
 * a deploy can upload the one of whoever started it.
 */
function readBranch(project: Project): Record<string, string | undefined> {
	if (project.dotenv[ID]) return branchIdentity(project);
	const missing = [ID, SUFFIX].filter((name) => !process.env[name]);
	if (missing.length > 0) {
		throw new Error(
			`The build does not know which Neon branch the pages call, because ${missing.join(" and ")} ${missing.length > 1 ? "are" : "is"} not set. On your computer, run \`neon link\` and \`neon env pull\` in ${project.dir}. On another host, set ${ID} and ${SUFFIX} to the values that \`neon env pull\` writes for the branch.`,
		);
	}
	return process.env;
}

/**
 * The custom domain of `api` for each one of `web`. A page is only on a custom domain when its
 * branch owns it, so this covers every kind of branch and the page picks by its own address.
 */
function customDomains(
	config: Config,
	{
		NEON_BRANCH_ID: id,
		NEON_BRANCH: name,
	}: Record<string, string | undefined>,
): Record<string, string> {
	if (config.branch && !name) {
		throw new Error(
			"neon.ts has a `branch` function, which can choose custom domains by name. Set NEON_BRANCH to the name of the branch.",
		);
	}
	const apiByOrigin: Record<string, string> = {};
	for (const isDefault of [true, false]) {
		for (const isProtected of [true, false]) {
			const branch = { id, name: name ?? "", exists: true };
			let functions: { slug: string; customDomains?: string[] }[] = [];
			try {
				functions =
					resolveConfig(config, { ...branch, isDefault, isProtected })
						.preview?.functions ?? [];
			} catch {
				// `neon.ts` can refuse a branch. If this one is refused, its deploy says so.
			}
			const domainsOf = (slug: string) =>
				functions.find((fn) => fn.slug === slug)?.customDomains ?? [];
			const [api] = domainsOf("api");
			if (api === undefined) continue;
			for (const web of domainsOf(FRONTEND_FUNCTION)) {
				apiByOrigin[`https://${web}`] ??= `https://${api}`;
			}
		}
	}
	return apiByOrigin;
}
