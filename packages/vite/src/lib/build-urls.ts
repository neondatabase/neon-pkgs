import { resolveConfig } from "@neon/config";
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
	/**
	 * By slug. `/` is the origin of the page. `web` is where the pages are, also on another host.
	 * A build that lacks `APP_ORIGIN` leaves it out.
	 */
	functions: Record<string, string>;
	/** The URL of `api` for a page on one of these origins. */
	apiByOrigin: Record<string, string>;
	/** The URL of `api` for a page while a server renders it, which has no origin yet. */
	apiOnServer?: string | undefined;
}

const {
	id: ID,
	name: NAME,
	functionHostSuffix: SUFFIX,
} = NEON_ENV_VAR_KEYS.branch;

/**
 * The URLs for a build. A Function other than `api` gets a token, which works from any site, so
 * its Neon URL is always right. `api` gets the session cookie, so it has to be on the site of
 * the page: next to the Function `web`, or on the origin of the page when another host serves it.
 */
export function buildUrls(
	project: Project,
	log: (message: string) => void,
	{ withServer = false }: { withServer?: boolean } = {},
): BrowserUrls {
	const slugs = project.functions
		.map(({ slug }) => slug)
		.filter((slug) => slug !== FRONTEND_FUNCTION);
	const isHosted = hasFrontend(project);
	const functions: Record<string, string> = {};
	const APP_ORIGIN = process.env.APP_ORIGIN ?? project.dotenv.APP_ORIGIN;
	if (APP_ORIGIN) functions[FRONTEND_FUNCTION] = APP_ORIGIN;
	if (!isHosted && slugs.includes("api")) functions.api = "/";
	const onNeon = slugs.filter((slug) => isHosted || slug !== "api");
	const hasServerCalls = withServer && functions.api !== undefined;
	if (onNeon.length === 0 && !hasServerCalls)
		return { functions, apiByOrigin: {} };

	const branch = readBranch(project);
	log(`[neon] The pages call the Functions of branch ${branch[ID]}.`);
	for (const slug of onNeon) functions[slug] = functionBaseUrl(slug, branch);
	return {
		functions,
		...(withServer && slugs.includes("api")
			? { apiOnServer: functionBaseUrl("api", branch) }
			: {}),
		apiByOrigin:
			isHosted && functions.api !== undefined
				? customDomains(project, branch[ID] ?? "", functions.api)
				: {},
	};
}

/**
 * Dotenv files decide when they name a branch, and have to agree with `.neon` and the
 * environment. Without them, as on a host, the environment decides. `.neon` does not, because
 * a deploy can upload the one of whoever started it.
 */
function readBranch(project: Project): Record<string, string | undefined> {
	if (project.usesProcessEnv || project.dotenv[ID]) {
		return branchIdentity(project);
	}
	const missing = [ID, SUFFIX].filter((name) => !process.env[name]);
	if (missing.length > 0) {
		throw new Error(
			`The build does not know which Neon branch the pages call, because ${missing.join(" and ")} ${missing.length > 1 ? "are" : "is"} not set. On your computer, run \`neon link\` and \`${project.setupCommand ?? "neon env pull"}\` in ${project.dir}. On another host, set ${ID} and ${SUFFIX} to the values that \`neon env pull\` writes for the branch.`,
		);
	}
	return { [ID]: process.env[ID], [SUFFIX]: process.env[SUFFIX] };
}

/** Every kind of branch, by the facts that `neon.ts` can read and the build does not know. */
const BRANCH_KINDS = [true, false].flatMap((isDefault) =>
	[true, false].flatMap((isProtected) =>
		[{}, { parentId: "br-parent" }].flatMap((parent) =>
			[{}, { expiresAt: "2100-01-01T00:00:00Z" }].map((expiry) => ({
				isDefault,
				isProtected,
				...parent,
				...expiry,
			})),
		),
	),
);

/**
 * Where `api` is for a page on each custom domain of `web`. The build does not know which kind
 * of branch it is for, and need not: it covers all of them, and a page is only on a domain that
 * its branch owns.
 */
function customDomains(
	{ config, dotenv }: Project,
	id: string,
	neonUrl: string,
): Record<string, string> {
	const name = dotenv[NAME] || process.env[NAME];
	if (config.branch && !name) {
		throw new Error(
			`neon.ts has a \`branch\` function, which can choose custom domains by name. Set ${NAME} to the name of the branch.`,
		);
	}
	const apiByOrigin: Record<string, string> = {};
	for (const kind of BRANCH_KINDS) {
		const branch = { id, name: name ?? "", exists: true, ...kind };
		let functions: { slug: string; customDomains?: string[] }[] = [];
		try {
			functions = resolveConfig(config, branch).preview?.functions ?? [];
		} catch {
			// `neon.ts` can refuse a branch. If it refuses this one, the deploy says so.
		}
		const domainsOf = (slug: string) =>
			functions.find((fn) => fn.slug === slug)?.customDomains ?? [];
		const [domain] = domainsOf("api");
		const api = domain === undefined ? neonUrl : `https://${domain}`;
		for (const web of domainsOf(FRONTEND_FUNCTION)) {
			const page = `https://${web}`;
			const known = apiByOrigin[page] ?? api;
			if (known !== api) {
				throw new Error(
					`neon.ts gives "web" the domain ${web} on branch ${name}, and "api" either ${known} or ${api}. That depends on more than the name of the branch, and the build knows only the name. Choose both domains by the same condition, such as the name.`,
				);
			}
			apiByOrigin[page] = api;
		}
	}
	return apiByOrigin;
}
