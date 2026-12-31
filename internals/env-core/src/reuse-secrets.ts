import {
	type Config,
	credentialScopesSatisfied,
	type NeonBranchSnapshot,
	type NeonCredentialMeta,
} from "@neon/config/v1";

import {
	createApiFromOptions,
	credentialEnvKeys,
	credentialName,
	defaultAiGatewayCredential,
	type FetchEnvOptions,
	type FunctionHostSuffixMode,
	fetchEnvKeysState,
	isLiveCredential,
	NEON_ENV_VAR_KEYS,
	policyEnvKeys,
	resolveBranchPolicy,
	STORAGE_KEY_SCOPES,
	toEntries,
} from "./env.js";

/**
 * What happened to the branch credential during a {@link fetchEnvReusingSecrets} call.
 */
export interface CredentialOutcome {
	/**
	 * `true` when secrets were revealed or minted this call, because none were persisted or
	 * the persisted ones could not be verified. `false` when the persisted secrets were
	 * verified and kept, and when the policy enables nothing credential-backed.
	 */
	issued: boolean;
	/**
	 * The env-var keys the branch credential's secrets surface under, given what the policy
	 * enables. Empty when the policy enables neither object storage nor the AI Gateway.
	 */
	keys: string[];
	/** The subset of {@link CredentialOutcome.keys} whose values this call revealed or minted. */
	fresh: string[];
	/** The subset of {@link CredentialOutcome.fresh} that comes from a new credential. */
	created: string[];
	/**
	 * `tokenId`s revoked because this call superseded them. Only ever credentials the persisted
	 * secrets named *and* that this tool issued for the AI Gateway alone. An Object Storage key
	 * is never revoked: a deployed app or another checkout may use the same one.
	 */
	revoked: string[];
	/**
	 * `tokenId`s this call superseded but left live, because they work for Object Storage or
	 * `revokeSuperseded` was `false`. Lets a caller name what it may have orphaned.
	 */
	superseded: string[];
}

/** A resolved branch env, ready to write to a dotenv file or inject into a process. */
export interface ReusedBranchEnv {
	/** Every Neon env var for the branch, as `{ KEY: value }`. */
	vars: Record<string, string>;
	/** What happened to the branch credential. */
	credential: CredentialOutcome;
	/** The `vars` the API returned empty. Those the env source has a value for carry that. */
	unreported: string[];
}

/** The branch credential's secrets as persisted in an env source. Empty string means absent. */
interface PersistedSecrets {
	accessKeyId: string;
	secretAccessKey: string;
	apiToken: string;
}

/**
 * Resolve a branch's env while keeping secrets the caller already holds.
 *
 * {@link fetchEnvKeys} reveals an existing credential, or mints one when none can be read.
 * This wrapper looks at what the caller already has, keeps each half that still works
 * (storage and gateway are independent), and asks `fetchEnv` for only the rest.
 *
 * The check is a real verification, not a presence test. A persisted secret is kept only when
 * it names a credential that still exists on this branch, is not revoked or expired, and has
 * the scopes. A `.env.example` placeholder, a credential revoked in the console, or one
 * copied in from another branch fails that check. An AI Gateway token also has to be the
 * platform default when the branch has one; a leftover `neon-env ${branch}` token is replaced
 * by it, and revoked unless it also works for Object Storage.
 *
 * None of this needs local bookkeeping, because the secrets carry their own credential id:
 * `AWS_ACCESS_KEY_ID` **is** the credential's `tokenId` (the storage gateway authenticates
 * against the full id), and the AI Gateway token is minted as `nt_live_<tokenIdShort>_<secret>`,
 * where `tokenIdShort` is what the credentials list reports. The env source being replaced is
 * the record of what the last call issued.
 *
 * ```ts
 * import { fetchEnvReusingSecrets } from "@neon-internals/env-core/reuse-secrets";
 *
 * const { vars, credential } = await fetchEnvReusingSecrets(config, {
 *     projectId,
 *     branch: "main",
 *     env: { ...process.env, ...readEnvFile(".env") },
 * });
 * if (credential.issued) console.log(`read again: ${credential.fresh.join(", ")}`);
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
		/**
		 * Resolve only these OS-level env vars. Omit for every key the policy enables.
		 * Credential verification and minting are scoped to this same selection.
		 */
		keys?: readonly string[];
		/** Vars the policy enables that the caller does not want. For a call without `keys`. */
		omitKeys?: readonly string[];
		/**
		 * Revoke the credential a freshly-minted one supersedes. Defaults to `true`.
		 *
		 * Pass `false` when this resolve covers only *part* of what the branch has. A
		 * partial resolve cannot tell whether a minted leftover its persisted secrets name
		 * also backs a service it is not resolving — and revoking it would kill that service
		 * while its vars, which this call is not rewriting, stay on disk and stop working.
		 * The cost is an orphaned credential, which is the safer of the two failures. An
		 * explicitly scoped `neon env pull` (`--service` or `--env`) is the caller that
		 * needs this. Platform defaults are never revoked.
		 */
		revokeSuperseded?: boolean;
		/** `always` adds `NEON_FUNCTION_HOST_SUFFIX` to a branch read that has no policy. */
		functionHostSuffix?: FunctionHostSuffixMode;
		/** The target branch, when the caller listed it already. */
		resolvedBranch?: NeonBranchSnapshot;
	},
): Promise<ReusedBranchEnv> {
	const {
		env: source = process.env,
		keys: requestedKeys,
		omitKeys = [],
		revokeSuperseded = true,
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

	const allPolicyKeys = policyEnvKeys(desired).filter(
		(key) => !omitKeys.includes(key),
	);
	const requested = requestedKeys ? new Set(requestedKeys) : null;
	const selectedPolicyKeys =
		requested === null
			? allPolicyKeys
			: [
					...allPolicyKeys.filter((key) => requested.has(key)),
					// Branch keys need no service in the policy, so a selection names them directly.
					...Object.values(NEON_ENV_VAR_KEYS.branch).filter(
						(key) =>
							requested.has(key) && !allPolicyKeys.includes(key),
					),
				];
	const selected = new Set(selectedPolicyKeys);
	const K = NEON_ENV_VAR_KEYS;
	const storageCredentialSelected =
		(desired.preview?.buckets.length ?? 0) > 0 &&
		(selected.has(K.storage.accessKeyId) ||
			selected.has(K.storage.secretAccessKey));
	const gatewayCredentialSelected =
		(desired.preview?.aiGatewayEnabled ?? false) &&
		selected.has(K.aiGateway.apiKey);
	const secretKeys = credentialEnvKeys({
		storage: storageCredentialSelected,
		aiGateway: gatewayCredentialSelected,
	}).filter((key) => selected.has(key));

	// Nothing credential-backed was selected, so there is nothing to preserve and no
	// credential to spend: fetch the selected values and skip the credentials endpoint.
	if (secretKeys.length === 0) {
		const fetched = await fetchEnvKeysState(
			config,
			{ ...fetchOptions, omitKeys },
			requested === null ? null : selectedPolicyKeys,
			{ branch, desired },
		);
		return {
			...preferPersisted(toEntries(fetched.env), source),
			credential: {
				issued: false,
				keys: [],
				fresh: [],
				created: [],
				revoked: [],
				superseded: [],
			},
		};
	}

	const persisted = readPersistedSecrets(source);
	const storageCredentialManaged =
		requested === null || storageCredentialSelected;
	const gatewayCredentialManaged =
		requested === null || gatewayCredentialSelected;
	const storageComplete = Boolean(
		persisted.accessKeyId && persisted.secretAccessKey,
	);
	const gatewayComplete = Boolean(persisted.apiToken);

	const listed =
		(storageCredentialManaged && persisted.accessKeyId !== "") ||
		(gatewayCredentialManaged && persisted.apiToken !== "")
			? await api.listCredentials(options.projectId, branch.id)
			: [];
	const named =
		listed.length > 0
			? namedCredentials(listed, persisted)
			: { storage: null, gateway: null };
	const now = Date.now();
	const gatewayDefault = defaultAiGatewayCredential(listed, now);

	const keepStorage =
		!storageCredentialSelected ||
		(storageComplete &&
			named.storage !== null &&
			credentialScopesSatisfied(
				named.storage.scopes,
				STORAGE_KEY_SCOPES,
			));
	const keepGateway =
		!gatewayCredentialSelected ||
		(gatewayComplete &&
			gatewayTokenReusable(named.gateway, gatewayDefault));

	const keptSecretKeys = credentialEnvKeys({
		storage: storageCredentialSelected && keepStorage,
		aiGateway: gatewayCredentialSelected && keepGateway,
	}).filter((key) => selected.has(key));

	// Ask for the selected policy values, minus the secrets we're keeping — which is what
	// stops `fetchEnv` from revealing or minting a credential it doesn't need. An unscoped
	// call stays `keys: null`: rewriting it as `policyEnvKeys` would drop
	// `NEON_FUNCTION_*_BASE_URL`.
	const fetchKeys =
		requested === null
			? null
			: selectedPolicyKeys.filter((key) => !keptSecretKeys.includes(key));
	const fetched = await fetchEnvKeysState(
		config,
		{
			...fetchOptions,
			api,
			omitKeys:
				requested === null ? [...omitKeys, ...keptSecretKeys] : [],
		},
		fetchKeys,
		// The branch this call verified credentials against, even if `options.branch` was a
		// name that has since been reused.
		{ branch, desired },
	);

	const { vars, unreported } = preferPersisted(
		toEntries(fetched.env),
		source,
	);
	for (const key of keptSecretKeys) {
		const value = source[key];
		if (value !== undefined) vars[key] = value;
	}

	const issued =
		(storageCredentialSelected && !keepStorage) ||
		(gatewayCredentialSelected && !keepGateway);
	if (!issued) {
		return {
			vars,
			unreported,
			credential: {
				issued: false,
				keys: secretKeys,
				fresh: [],
				created: [],
				revoked: [],
				superseded: [],
			},
		};
	}

	// A replacement was revealed or minted, so revoke leftovers this tool issued: the
	// `neon-env ${branch}` credentials the old secrets named. Platform defaults are never
	// revoked. Everything else on the branch is left alone: it may belong to a teammate,
	// another checkout, or a deployed function. So may anything with a storage scope, which
	// every checkout of the branch can have been given.
	//
	// Revoked *after* the fetch, so a failed fetch leaves the caller's existing secrets working.
	const replaced = new Map<string, NeonCredentialMeta>();
	for (const meta of [
		storageCredentialManaged && !keepStorage ? named.storage : null,
		gatewayCredentialManaged && !keepGateway ? named.gateway : null,
	]) {
		if (
			meta !== null &&
			meta.principalType === "user" &&
			meta.name === credentialName(branch.name) &&
			!namesCredential(readPersistedSecrets(vars), meta)
		) {
			replaced.set(meta.tokenId, meta);
		}
	}
	const revoked: string[] = [];
	const superseded: string[] = [];
	for (const { tokenId, scopes } of replaced.values()) {
		if (
			!revokeSuperseded ||
			scopes.some((scope) => scope.startsWith("storage:"))
		) {
			superseded.push(tokenId);
			continue;
		}
		await api.revokeCredential(options.projectId, branch.id, tokenId);
		revoked.push(tokenId);
	}

	return {
		vars,
		unreported,
		credential: {
			issued: true,
			keys: secretKeys,
			fresh: secretKeys.filter((key) => !keptSecretKeys.includes(key)),
			created: fetched.created.filter((key) => selected.has(key)),
			revoked,
			superseded,
		},
	};
}

/** Read the branch credential's secrets out of an env source. */
function readPersistedSecrets(source: NodeJS.ProcessEnv): PersistedSecrets {
	const storage = NEON_ENV_VAR_KEYS.storage;
	const gateway = NEON_ENV_VAR_KEYS.aiGateway;
	return {
		accessKeyId: source[storage.accessKeyId] ?? "",
		secretAccessKey: source[storage.secretAccessKey] ?? "",
		apiToken: source[gateway.apiKey] ?? "",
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
): Pick<ReusedBranchEnv, "vars" | "unreported"> {
	const out = { ...vars };
	const unreported = Object.keys(out).filter((key) => out[key] === "");
	for (const key of unreported) {
		const persisted = source[key];
		if (persisted !== undefined && persisted !== "") out[key] = persisted;
	}
	return { vars: out, unreported };
}

/**
 * The credential id embedded in an AI Gateway token. The API mints them as
 * `nt_live_<tokenIdShort>_<secret>`, and `tokenIdShort` is the public identifier the credentials
 * list reports — so a persisted token names the credential that issued it. Returns `null` for
 * anything not in that shape (a `.env.example` placeholder, a hand-typed value), which callers
 * treat as unverifiable.
 */
function gatewayTokenIdShort(apiToken: string): string | null {
	return /^nt_live_([^_]+)_.+$/.exec(apiToken)?.[1] ?? null;
}

/**
 * The live credentials the persisted secrets name — at most one per half. A half that names
 * nothing contributes nothing, which is what a placeholder, a credential revoked in the
 * console, and one copied in from another branch all look like from here.
 */
function namedCredentials(
	live: NeonCredentialMeta[],
	persisted: PersistedSecrets,
): { storage: NeonCredentialMeta | null; gateway: NeonCredentialMeta | null } {
	const usable = live.filter((meta) => isLiveCredential(meta, Date.now()));
	const shortId = persisted.apiToken
		? gatewayTokenIdShort(persisted.apiToken)
		: null;
	return {
		storage: persisted.accessKeyId
			? (usable.find((meta) => meta.tokenId === persisted.accessKeyId) ??
				null)
			: null,
		gateway: shortId
			? (usable.find((meta) => meta.tokenIdShort === shortId) ?? null)
			: null,
	};
}

/** Whether one of `secrets` belongs to the credential. */
function namesCredential(
	secrets: PersistedSecrets,
	meta: NeonCredentialMeta,
): boolean {
	return (
		secrets.accessKeyId === meta.tokenId ||
		gatewayTokenIdShort(secrets.apiToken) === meta.tokenIdShort
	);
}

/**
 * Whether a persisted AI Gateway token can be reused. When the branch has a platform
 * default, only that is reusable. Without one, any live credential with the scope is.
 */
function gatewayTokenReusable(
	named: NeonCredentialMeta | null,
	defaultMeta: NeonCredentialMeta | null,
): boolean {
	if (named === null) return false;
	if (defaultMeta !== null) return named.tokenId === defaultMeta.tokenId;
	return credentialScopesSatisfied(named.scopes, ["ai_gateway:invoke"]);
}
