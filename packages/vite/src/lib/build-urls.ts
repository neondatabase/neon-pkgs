import { deployedUrls } from "./function-urls.js";
import {
	FRONTEND_FUNCTION,
	hasBranchVariables,
	type Project,
} from "./project.js";

/** By slug. `/` is the origin of the page, and `null` a URL that the build does not know. */
export type FunctionUrls = Record<string, string | null>;

/**
 * The URL of every Function for a build: the value of `NEON_FUNCTION_<SLUG>_URL`, and
 * otherwise the URL on the linked branch. A build on another host has no branch variables, so
 * it needs the variable of each Function that the browser calls. `api` is always one of them.
 */
export async function buildUrls(
	project: Project,
	warn: (message: string) => void,
): Promise<FunctionUrls> {
	const urls: FunctionUrls = {};
	for (const { slug } of project.functions) {
		const name = variableOf(slug);
		const value = process.env[name] || project.dotenv[name];
		urls[slug] = value ? readUrl(name, value) : null;
	}
	const unknown = Object.keys(urls).filter((slug) => urls[slug] === null);
	if (unknown.length === 0) return urls;
	// Without any URL, the branch is more likely to be missing than not needed.
	const hasNone = unknown.length === Object.keys(urls).length;
	const { branch } = project.link;
	if (hasBranchVariables(project) || (hasNone && branch !== undefined)) {
		return { ...urls, ...(await deployedUrls(project, unknown)) };
	}

	const missing = unknown.filter((slug) => slug !== FRONTEND_FUNCTION);
	if (missing.length === 0) return urls;
	const names = missing.map(variableOf).join(", ");
	if (hasNone || missing.includes("api")) {
		const problem =
			branch === undefined
				? `No Neon branch is linked in ${project.dir}. Run \`neon link\``
				: `The variables of branch ${branch} are not set in ${project.dir}. Run \`neon env pull\``;
		throw new Error(
			`${problem}, or give the build the URL of each Function that the browser calls: ${names}.`,
		);
	}
	warn(
		`[neon] The build has no URL for ${missing.join(", ")}. If the browser calls it, add ${names}.`,
	);
	return urls;
}

const variableOf = (slug: string) => `NEON_FUNCTION_${slug.toUpperCase()}_URL`;

function readUrl(name: string, value: string): string {
	if (value === "/") return value;
	const url = URL.canParse(value) ? new URL(value) : undefined;
	if (!url || !/^https?:$/.test(url.protocol) || url.search || url.hash) {
		throw new Error(
			`${name} is ${JSON.stringify(value)}. It has to be a URL such as https://api.example.com, or / when the host of the page forwards requests to the Function.`,
		);
	}
	return url.origin + url.pathname.replace(/\/$/, "");
}
