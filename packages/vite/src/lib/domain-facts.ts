import type { BranchTarget, Config } from "@neon/config";
import { FRONTEND_FUNCTION } from "./project.js";

/**
 * Throws when the domains of `web` and `api` can depend on a fact that `branch` does not have.
 * A policy can compare a fact with any value, which no guess finds, so it counts when the
 * policy reads it and sets one of these domains in the same evaluation.
 */
export function assertDomainFacts(
	config: Config,
	branch: Omit<BranchTarget, "exists">,
	caller: string,
	remedy: (facts: string) => string,
): void {
	const missing = ["parentId", "expiresAt"].filter(
		(fact) => !(fact in branch),
	);
	const read: unknown[] = [];
	for (const parentId of [undefined, "br-parent"]) {
		for (const expiresAt of [undefined, "2100-01-01T00:00:00Z"]) {
			const readNow: unknown[] = [];
			const target = new Proxy(
				{ parentId, expiresAt, ...branch, exists: true },
				{
					get(facts, fact) {
						readNow.push(fact);
						return Reflect.get(facts, fact);
					},
				},
			);
			if (setsDomains(config, target)) read.push(...readNow);
		}
	}
	const unknown = missing.filter((fact) => read.includes(fact));
	if (unknown.length === 0) return;
	const facts = unknown.map((fact) => `\`${fact}\``).join(" and ");
	throw new Error(
		`${caller} does not know ${facts}, which the \`branch\` function in neon.ts reads when it sets the custom domains of "web" and "api". ${remedy(facts)}`,
	);
}

function setsDomains({ branch }: Config, target: BranchTarget): boolean {
	try {
		const tuning = branch?.(target);
		const functions = tuning?.functions ?? tuning?.preview?.functions;
		return [FRONTEND_FUNCTION, "api"].some(
			(slug) => functions?.[slug]?.customDomains !== undefined,
		);
	} catch {
		// `neon.ts` can refuse a branch. If it refuses the real one, `resolveConfig` says so.
		return false;
	}
}
