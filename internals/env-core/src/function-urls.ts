import { type BranchTarget, type Config, resolveConfig } from "@neon/config/v1";
import { NEON_ENV_VAR_KEYS } from "./env.js";
import { functionBaseUrl } from "./function-base-url.js";

/** What `neon.ts` can read about a branch, apart from its ID. */
export type BranchFact = Exclude<keyof BranchTarget, "id" | "exists">;

export interface FunctionUrlsOptions {
	branch: Omit<BranchTarget, "exists"> & { id: string };
	/** `NEON_FUNCTION_HOST_SUFFIX` of the branch. */
	hostSuffix: string | undefined;
	/** The facts that `branch` lacks because the caller does not know them. */
	unknown?: readonly BranchFact[];
	/** Default: every Function in `config`. */
	slugs?: readonly string[];
}

/** The URLs depend on facts about the branch that the caller does not know. */
export class UnknownBranchFactsError extends Error {
	override readonly name = "UnknownBranchFactsError";
	constructor(readonly facts: readonly BranchFact[]) {
		super(
			`The URLs of the Functions depend on ${facts.map((fact) => `branch.${fact}`).join(" and ")}, which is not known.`,
		);
	}
}

/** The URLs that reach a Function. The first is the one to use. */
export type FunctionUrls = Record<string, [string, ...string[]]>;

/**
 * The public URLs of each Function in `config` on a branch, by slug: its custom domains on that
 * branch, and without any the URL that every Function has.
 *
 * @throws {UnknownBranchFactsError} when `unknown` facts decide which domains those are.
 */
export function functionUrls(
	config: Config,
	{ branch, hostSuffix, unknown = [], slugs }: FunctionUrlsOptions,
): FunctionUrls {
	const read = new Set<BranchFact>();
	const observed = observeBranch(config, (key) => {
		const fact = unknown.find((name) => name === key);
		if (fact !== undefined) read.add(fact);
	});
	const domainsWith = (flags: Flags): Domains => {
		const target = { ...branch, ...flags, exists: true };
		try {
			return (resolveConfig(observed, target).preview?.functions ?? [])
				.filter(({ slug }) => slugs?.includes(slug) ?? true)
				.map(({ slug, customDomains = [] }) => [slug, customDomains]);
		} catch (error) {
			// A policy can fail on a fact that is missing.
			if (untried(read).length > 0) return [];
			throw error;
		}
	};

	// A flag has two values, so both can be tried. That also covers the static `customDomains`,
	// which depend on `isDefault` without a policy that reads it.
	const flags = FLAGS.filter((fact) => unknown.includes(fact));
	const attempts = combinations(flags);
	const changesWith = (flag: Flag) =>
		attempts.some(
			(attempt) =>
				JSON.stringify(domainsWith(attempt)) !==
				JSON.stringify(
					domainsWith({ ...attempt, [flag]: !attempt[flag] }),
				),
		);
	const decisive = flags.filter(changesWith);
	const domains = domainsWith(attempts[0] ?? {});
	const missing = [...untried(read), ...decisive];
	if (missing.length > 0) throw new UnknownBranchFactsError(missing);

	return Object.fromEntries(
		domains.map(([slug, [first, ...others]]) => [
			slug,
			first === undefined
				? [functionBaseUrl(slug, variables(branch.id, hostSuffix))]
				: [toUrl(first), ...others.map(toUrl)],
		]),
	);
}

const toUrl = (domain: string) => `https://${domain}`;

const variables = (id: string, hostSuffix: string | undefined) => ({
	[NEON_ENV_VAR_KEYS.branch.id]: id,
	[NEON_ENV_VAR_KEYS.branch.functionHostSuffix]: hostSuffix,
});

type Domains = (readonly [slug: string, domains: string[]])[];

const FLAGS = ["isDefault", "isProtected"] as const;
type Flag = (typeof FLAGS)[number];
type Flags = Partial<Record<Flag, boolean>>;

const untried = (read: ReadonlySet<BranchFact>): BranchFact[] =>
	[...read].filter((fact) => !FLAGS.some((flag) => flag === fact));

const combinations = (flags: readonly Flag[]): Flags[] =>
	flags.reduce<Flags[]>(
		(all, flag) =>
			all.flatMap((values) => [
				{ ...values, [flag]: true },
				{ ...values, [flag]: false },
			]),
		[{}],
	);

/** The same config, with a call of `onRead` for each property that its `branch` function uses. */
function observeBranch(
	config: Config,
	onRead: (key: string | symbol) => void,
): Config {
	const { branch: policy } = config;
	if (!policy) return config;
	return {
		...config,
		branch: (target) =>
			policy(
				new Proxy(target, {
					get: (object, key) => {
						onRead(key);
						return Reflect.get(object, key);
					},
					has: (object, key) => {
						onRead(key);
						return Reflect.has(object, key);
					},
				}),
			),
	};
}
