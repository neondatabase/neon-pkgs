import { NEON_ENV_VAR_KEYS } from "@neon-internals/env-core/env";
import { branchIdentity, type Project } from "./project.js";

export interface BuildBranch {
	id: string;
	/** Nothing when `NEON_BRANCH` is not set. */
	name?: string;
	hostSuffix: string;
	projectId?: string;
}

const {
	id: ID,
	name: NAME,
	functionHostSuffix: SUFFIX,
} = NEON_ENV_VAR_KEYS.branch;

/**
 * The branch that a build is for. Dotenv files decide when they name one, and have to agree
 * with `.neon` and the environment. Without them, as on a host, the environment decides.
 * `.neon` does not, because a deploy can upload the one of whoever started it.
 */
export function buildBranch(
	project: Project,
	warn: (message: string) => void,
): BuildBranch {
	const { dir, dotenv, link } = project;
	if (dotenv[ID]) {
		const variables = branchIdentity(project);
		return {
			id: variables[ID] ?? "",
			name: variables[NAME],
			hostSuffix: variables[SUFFIX] ?? "",
			projectId: link.projectId,
		};
	}

	const { [ID]: id, [NAME]: name, [SUFFIX]: hostSuffix } = process.env;
	if (!id || !hostSuffix) {
		const missing = [id ? [] : ID, hostSuffix ? [] : SUFFIX].flat();
		throw new Error(
			`The build does not know which Neon branch the pages call, because ${missing.join(" and ")} ${missing.length > 1 ? "are" : "is"} not set. On your computer, run ${link.branch ? "`neon env pull`" : "`neon link`"} in ${dir}. On another host, set ${ID} and ${SUFFIX} to the values that \`neon env pull\` writes for the branch.`,
		);
	}
	if (link.branch && link.branch !== id && link.branch !== name) {
		warn(
			`[neon] The environment names branch ${name || id}, and .neon links ${link.branch}. The build uses the environment.`,
		);
	}
	return {
		id,
		...(name && { name }),
		hostSuffix,
		projectId: process.env.NEON_PROJECT_ID || link.projectId,
	};
}
