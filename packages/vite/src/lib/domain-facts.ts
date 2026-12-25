import type { BranchTarget, Config } from "@neon/config";
import { FRONTEND_FUNCTION } from "./project.js";

const PARENT = { parentId: "br-parent" };
const EXPIRATION = { expiresAt: "2100-01-01T00:00:00Z" };
const GUESSES = [{}, PARENT, EXPIRATION, { ...PARENT, ...EXPIRATION }];

/**
 * Throws when the domains of `web` and `api` can depend on a fact that `branches`, every kind of
 * branch that this can be, does not have. A policy can compare a fact with any value, which no
 * guess finds, so a read is enough when the policy also sets one of these domains.
 */
export function assertDomainFacts(
	config: Config,
	branches: Omit<BranchTarget, "exists">[],
	caller: string,
	remedy: (facts: string) => string,
): void {
	const read = new Set<string | symbol>();
	let canSetDomains = false;
	for (const branch of branches) {
		for (const guess of GUESSES) {
			const target = new Proxy(
				{ ...guess, ...branch, exists: true },
				{
					get(facts, fact) {
						read.add(fact);
						return Reflect.get(facts, fact);
					},
					has(facts, fact) {
						read.add(fact);
						return Reflect.has(facts, fact);
					},
					getOwnPropertyDescriptor(facts, fact) {
						read.add(fact);
						return Reflect.getOwnPropertyDescriptor(facts, fact);
					},
				},
			);
			if (setsDomains(config, target)) canSetDomains = true;
		}
	}
	const unknown = ["parentId", "expiresAt"].filter(
		(fact) => read.has(fact) && !branches.every((branch) => fact in branch),
	);
	if (!canSetDomains || unknown.length === 0) return;
	const facts = unknown.map((fact) => `\`${fact}\``).join(" and ");
	throw new Error(
		`${caller} does not know ${facts}, and the custom domains that the \`branch\` function in neon.ts gives "web" and "api" can depend on that. ${remedy(facts)}`,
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
