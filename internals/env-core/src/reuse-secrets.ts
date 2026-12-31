import type { Config, NeonBranchSnapshot } from "@neon/config/v1";

import {
	createApiFromOptions,
	credentialEnvKeys,
	type FetchEnvKeysOptions,
	type FetchEnvKeysState,
	type FetchEnvOptions,
	type FunctionHostSuffixMode,
	fetchEnvKeysState,
	NEON_ENV_VAR_KEYS,
	policyEnvKeys,
	resolveBranchPolicy,
	type SavedSecrets,
	toEntries,
} from "./env.js";

/**
 * What happened to the branch credential during a {@link fetchEnvReusingSecrets} call.
 */
export interface CredentialOutcome {
	/**
	 * The env-var keys the branch credential's secrets surface under, given what the policy
	 * enables. Empty when the policy enables neither object storage nor the AI Gateway.
	 */
	keys: string[];
	/** The subset of {@link CredentialOutcome.keys} whose value differs from the env source's. */
	fresh: string[];
	/** The subset of {@link CredentialOutcome.fresh} that comes from a new credential. */
	created: string[];
}

/** A resolved branch env, ready to write to a dotenv file or inject into a process. */
export interface ReusedBranchEnv {
	/** Every Neon env var for the branch, as `{ KEY: value }`. */
	vars: Record<string, string>;
	/** What happened to the branch credential. */
	credential: CredentialOutcome;
	/** See {@link FetchEnvKeysState}. The Auth URL in `vars` then comes from the env source. */
	unreportedAuth?: FetchEnvKeysState["unreportedAuth"];
}

/**
 * Resolve a branch's env while keeping the credentials the caller already holds.
 *
 * {@link fetchEnvKeys} alone picks the platform default credentials. This wrapper hands it
 * the secrets a previous call persisted, and each one stays while the credential it names is
 * live on the branch and has the scopes. A `.env.example` placeholder, a credential revoked
 * in the console, or one copied in from another branch names none, so it is replaced.
 *
 * It never revokes the credential behind a replaced secret: several checkouts and deployed
 * apps can hold the same one, and nothing observable tells whether they do.
 *
 * None of this needs local bookkeeping, because the secrets carry their own credential id:
 * `AWS_ACCESS_KEY_ID` **is** the credential's `tokenId` (the storage gateway authenticates
 * against the full id), and the AI Gateway token is minted as `nt_live_<tokenIdShort>_<secret>`,
 * where `tokenIdShort` is what the credentials list reports.
 *
 * ```ts
 * import { fetchEnvReusingSecrets } from "@neon-internals/env-core/reuse-secrets";
 *
 * const { vars, credential } = await fetchEnvReusingSecrets(config, {
 *     projectId,
 *     branch: "main",
 *     env: withEnvFile(process.env, readEnvFile(".env")),
 * });
 * console.log(`changed: ${credential.fresh.join(", ")}`);
 * ```
 */
export async function fetchEnvReusingSecrets<const C extends Config>(
	config: C,
	options: FetchEnvOptions & {
		/**
		 * Env source holding secrets a previous call persisted — `process.env` layered with a
		 * `.env` file, typically. Defaults to `process.env`.
		 */
		env?: NodeJS.ProcessEnv;
		/** More env sources, whose credentials are tried after those of `env`, before any other. */
		envFiles?: readonly NodeJS.ProcessEnv[];
		/**
		 * Resolve only these OS-level env vars. Omit for every key the policy enables.
		 * Reading and minting credentials is scoped to this same selection.
		 */
		keys?: readonly string[];
		/** Vars the policy enables that the caller does not want. For a call without `keys`. */
		omitKeys?: readonly string[];
		realtime?: FetchEnvKeysOptions["realtime"];
		/** `always` adds `NEON_FUNCTION_HOST_SUFFIX` to a branch read that has no policy. */
		functionHostSuffix?: FunctionHostSuffixMode;
		/** The target branch, when the caller listed it already. */
		resolvedBranch?: NeonBranchSnapshot;
	},
): Promise<ReusedBranchEnv> {
	const {
		env: source = process.env,
		envFiles = [],
		keys: requestedKeys,
		omitKeys = [],
		resolvedBranch,
		...fetchOptions
	} = options;
	const api = options.api ?? createApiFromOptions(options);
	const { branch, desired } = await resolveBranchPolicy(
		config,
		options,
		api,
		resolvedBranch,
	);

	const policyKeys = policyEnvKeys(desired);
	const isSelected = (key: string): boolean =>
		requestedKeys === undefined
			? !omitKeys.includes(key)
			: requestedKeys.includes(key);
	// An unscoped call stays `keys: null`: rewriting it as `policyEnvKeys` would drop the
	// variables that no policy declares. Branch keys need no service in the policy, so a
	// selection names them directly.
	const fetchKeys =
		requestedKeys === undefined
			? null
			: [
					...new Set([
						...policyKeys,
						...Object.values(NEON_ENV_VAR_KEYS.branch),
					]),
				].filter(isSelected);
	const fetched = await fetchEnvKeysState(
		config,
		{
			...fetchOptions,
			api,
			omitKeys,
			saved: [source, ...envFiles].map(savedSecrets),
		},
		fetchKeys,
		{ branch, desired },
	);

	const vars = preferPersisted(toEntries(fetched.env), source);
	const keys = credentialEnvKeys({
		storage: true,
		aiGateway: true,
	}).filter((key) => policyKeys.includes(key) && isSelected(key));
	return {
		vars,
		unreportedAuth: fetched.unreportedAuth,
		credential: {
			keys,
			fresh: keys.filter((key) => vars[key] !== source[key]),
			created: fetched.created.filter(isSelected),
		},
	};
}

/**
 * `base` with an env file's variables on top, as {@link fetchEnvReusingSecrets} wants them.
 * Both halves of the Object Storage key come from the file when it has one, so a key id never
 * gets the secret of another key.
 */
export function withEnvFile(
	base: NodeJS.ProcessEnv,
	file: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
	const { accessKeyId, secretAccessKey } = NEON_ENV_VAR_KEYS.storage;
	const pair =
		file[accessKeyId] === undefined && file[secretAccessKey] === undefined
			? {}
			: {
					[accessKeyId]: file[accessKeyId] ?? "",
					[secretAccessKey]: file[secretAccessKey] ?? "",
				};
	return { ...base, ...file, ...pair };
}

/** Read the branch credential's secrets out of an env source. */
export function savedSecrets(source: NodeJS.ProcessEnv): SavedSecrets {
	const { storage, aiGateway } = NEON_ENV_VAR_KEYS;
	return {
		accessKeyId: source[storage.accessKeyId] ?? "",
		secretAccessKey: source[storage.secretAccessKey] ?? "",
		apiToken: source[aiGateway.apiKey] ?? "",
	};
}

/**
 * Keep a persisted value rather than overwriting it with an empty fetched one.
 *
 * Neon Auth's `base_url` is the case that needs this: integrations created before the API
 * returned it answer with an empty string, and the persisted copy is the only one left. An
 * empty fetched value never carries more information than a non-empty persisted one, so
 * preferring the latter is safe for every var — and it keeps a pull from blanking a working
 * line in someone's `.env`.
 */
function preferPersisted(
	vars: Record<string, string>,
	source: NodeJS.ProcessEnv,
): Record<string, string> {
	const out = { ...vars };
	for (const [key, value] of Object.entries(out)) {
		if (value !== "") continue;
		const persisted = source[key];
		if (persisted !== undefined && persisted !== "") out[key] = persisted;
	}
	return out;
}
