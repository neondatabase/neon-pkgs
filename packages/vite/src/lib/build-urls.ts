import type { FunctionUrlsOptions } from "@neon-internals/env-core/function-urls";
import {
	functionUrls,
	UnknownBranchFactsError,
} from "@neon-internals/env-core/function-urls";
import { askForBranch } from "./ask-for-branch.js";
import { type BuildBranch, buildBranch } from "./build-branch.js";
import { FRONTEND_FUNCTION, type Project } from "./project.js";

/** By slug. `/` is the origin of the page. */
export type BrowserUrls = Record<string, string>;

/**
 * The URL of every Function that a page can call, for a build. The host of the page forwards
 * requests for the `sameOrigin` ones, so their URLs do not depend on the branch.
 */
export async function buildUrls(
	project: Project,
	{
		sameOrigin,
		logger,
	}: {
		sameOrigin: readonly string[];
		logger: { info(message: string): void; warn(message: string): void };
	},
): Promise<BrowserUrls> {
	const callable = project.functions
		.map(({ slug }) => slug)
		.filter((slug) => slug !== FRONTEND_FUNCTION);
	const unknown = sameOrigin.find((slug) => !callable.includes(slug));
	if (unknown !== undefined) {
		throw new Error(
			`The option sameOrigin of the neon() plugin names "${unknown}", which is not a Function in neon.ts that a page calls. Those are: ${callable.join(", ") || "none"}.`,
		);
	}
	const forwarded = sameOrigin.map((slug) => [slug, "/"]);
	const slugs = callable.filter((slug) => !sameOrigin.includes(slug));
	if (slugs.length === 0) return Object.fromEntries(forwarded);

	const branch = buildBranch(project, logger.warn);
	logger.info(
		`[neon] The pages call the Functions of branch ${branch.name ? `${branch.name} (${branch.id})` : branch.id}.`,
	);
	const urls = await deployedUrls(project, branch, slugs);
	return Object.fromEntries([
		...forwarded,
		...Object.entries(urls).map(([slug, [url]]) => [slug, url]),
	]);
}

/** Asks Neon about the branch only when `neon.ts` needs more than the variables say. */
async function deployedUrls(
	project: Project,
	branch: BuildBranch,
	slugs: readonly string[],
) {
	const { id, name = "", hostSuffix } = branch;
	const resolve = (known: Pick<FunctionUrlsOptions, "branch" | "unknown">) =>
		functionUrls(project.config, { ...known, hostSuffix, slugs });
	try {
		return resolve({
			branch: { id, name },
			unknown: [
				...(branch.name ? [] : (["name"] as const)),
				"isDefault",
				"isProtected",
				"parentId",
				"expiresAt",
			],
		});
	} catch (error) {
		if (!(error instanceof UnknownBranchFactsError)) throw error;
		return resolve({
			branch: await askForBranch(project, branch, error.facts),
		});
	}
}
