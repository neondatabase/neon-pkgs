import { NEON_ENV_VAR_KEYS } from "@neon-internals/env-core/env";
import { didYouMean, REDACTED_INVALID_VALUE } from "./errors.js";
import { NEON_SERVICES, type NeonService } from "./neon_services.js";

/** Lakebase Search is a pair of Postgres extensions and contributes no env vars. */
export const ENV_PULL_SERVICES = NEON_SERVICES.filter(
	(service): service is Exclude<NeonService, "search"> =>
		service !== "search",
);

/**
 * The `PG*` variables the Neon Functions runtime injects next to `DATABASE_URL`. A pull
 * writes them only when asked (`--pg`, `env.pg` in neon.ts, `-e`, or a file that already
 * holds pulled ones), because the same names configure any other Postgres the machine talks to.
 */
export const PG_ENV_KEYS = [
	"PGHOST",
	"PGHOST_UNPOOLED",
	"PGUSER",
	"PGDATABASE",
	"PGPASSWORD",
] as const;
export type PgEnvKey = (typeof PG_ENV_KEYS)[number];

export const isPgEnvKey = (key: string): key is PgEnvKey =>
	PG_ENV_KEYS.some((pgKey) => pgKey === key);

/**
 * The `PG*` variables for a branch, derived the way the Functions runtime sets them: host,
 * user, database, and password from the pooled `DATABASE_URL`, and `PGHOST_UNPOOLED` from
 * `DATABASE_URL_UNPOOLED`. Returns only what the given URLs provide.
 */
export const pgEnvVars = (
	vars: Record<string, string>,
): Record<string, string> => {
	const pooled = vars[NEON_ENV_VAR_KEYS.postgres.databaseUrl];
	const unpooled = vars[NEON_ENV_VAR_KEYS.postgres.databaseUrlUnpooled];
	const url = pooled === undefined ? undefined : new URL(pooled);
	const out: Record<string, string> = {};
	if (url) out.PGHOST = url.hostname;
	if (unpooled !== undefined)
		out.PGHOST_UNPOOLED = new URL(unpooled).hostname;
	if (url) {
		out.PGUSER = decodeURIComponent(url.username);
		out.PGDATABASE = decodeURIComponent(url.pathname.slice(1));
		out.PGPASSWORD = decodeURIComponent(url.password);
	}
	return out;
};

/**
 * Whether a dotenv file holds the `PG*` set a Neon pull writes: `PGHOST` is the pooler host
 * of the endpoint `PGHOST_UNPOOLED` names (`ep-x-pooler.<rest>` next to `ep-x.<rest>`).
 * Those lines follow the branch on every pull, so a checkout doesn't leave `psql` on the
 * previous branch. A `PGHOST` set by hand, such as `localhost`, doesn't form that pair.
 */
export const hasPulledPgEnv = (env: Record<string, string>): boolean => {
	const direct = env.PGHOST_UNPOOLED;
	if (env.PGHOST === undefined || direct === undefined) return false;
	const [endpoint = "", ...rest] = direct.split(".");
	return (
		endpoint.startsWith("ep-") &&
		rest.length > 0 &&
		env.PGHOST === [`${endpoint}-pooler`, ...rest].join(".")
	);
};

/**
 * The keys to fetch for a selection: `PG*` keys are derived from the connection URIs, so
 * they need the URI they come from. The caller writes only the selected keys.
 */
export const fetchKeysFor = (selected: readonly string[]): string[] => {
	const keys = new Set(selected);
	for (const key of selected) {
		if (!isPgEnvKey(key)) continue;
		keys.add(
			key === "PGHOST_UNPOOLED"
				? NEON_ENV_VAR_KEYS.postgres.databaseUrlUnpooled
				: NEON_ENV_VAR_KEYS.postgres.databaseUrl,
		);
	}
	return [...keys];
};

export const ENV_PULL_KEYS = [
	...Object.values(NEON_ENV_VAR_KEYS.postgres),
	...PG_ENV_KEYS,
	NEON_ENV_VAR_KEYS.branch.name,
	NEON_ENV_VAR_KEYS.branch.id,
	NEON_ENV_VAR_KEYS.branch.functionHostSuffix,
	...Object.values(NEON_ENV_VAR_KEYS.auth),
	...Object.values(NEON_ENV_VAR_KEYS.dataApi),
	...Object.values(NEON_ENV_VAR_KEYS.realtime),
	...Object.values(NEON_ENV_VAR_KEYS.storage),
	...Object.values(NEON_ENV_VAR_KEYS.aiGateway),
] as const;
export type EnvPullKey = (typeof ENV_PULL_KEYS)[number];

export const ENV_PULL_KEY_HELP = ENV_PULL_KEYS.join(", ");

/**
 * The per-function URL vars earlier releases wrote (`NEON_FUNCTION_<SLUG>_BASE_URL`), replaced
 * by `NEON_BRANCH_ID` + `NEON_FUNCTION_HOST_SUFFIX`. Recognized only to prune them from a
 * pulled file and to point `--env` callers at `functionBaseUrl`.
 */
export const isLegacyFunctionBaseUrlKey = (key: string): boolean =>
	/^NEON_FUNCTION_[A-Z0-9]{1,20}_BASE_URL$/.test(key);

/** The OS-level env vars each service contributes to a pulled `.env`. */
const SERVICE_ENV_KEYS: Record<NeonService, readonly EnvPullKey[]> = {
	postgres: Object.values(NEON_ENV_VAR_KEYS.postgres),
	auth: Object.values(NEON_ENV_VAR_KEYS.auth),
	"data-api": Object.values(NEON_ENV_VAR_KEYS.dataApi),
	realtime: Object.values(NEON_ENV_VAR_KEYS.realtime),
	"object-storage": Object.values(NEON_ENV_VAR_KEYS.storage),
	"ai-gateway": Object.values(NEON_ENV_VAR_KEYS.aiGateway),
	functions: [NEON_ENV_VAR_KEYS.branch.functionHostSuffix],
	search: [],
};

/**
 * The subset of {@link SERVICE_ENV_KEYS} a pull *owns*, and so may prune from the target file
 * when the branch no longer has it. Object storage is deliberately absent: it is emitted under
 * the third-party `AWS_*` names, which collide with credentials a user may set by hand, so
 * `env pull` only ever writes them.
 */
const SERVICE_OWNED_ENV_KEYS: Record<NeonService, readonly string[]> = {
	...SERVICE_ENV_KEYS,
	"object-storage": [],
};

/**
 * Branch identity. Not a service — every branch has a name and an id — so a scoped pull
 * refreshes it alongside whatever services were selected.
 */
export const BRANCH_ENV_KEYS: readonly string[] = [
	NEON_ENV_VAR_KEYS.branch.name,
	NEON_ENV_VAR_KEYS.branch.id,
];

const ENV_KEY_SERVICE: Record<
	(typeof ENV_PULL_KEYS)[number],
	NeonService | null
> = {
	DATABASE_URL: "postgres",
	DATABASE_URL_UNPOOLED: "postgres",
	PGHOST: "postgres",
	PGHOST_UNPOOLED: "postgres",
	PGUSER: "postgres",
	PGDATABASE: "postgres",
	PGPASSWORD: "postgres",
	NEON_BRANCH: null,
	NEON_BRANCH_ID: null,
	NEON_FUNCTION_HOST_SUFFIX: "functions",
	NEON_AUTH_BASE_URL: "auth",
	NEON_AUTH_JWKS_URL: "auth",
	NEON_DATA_API_URL: "data-api",
	NEON_REALTIME_URL: "realtime",
	NEON_REALTIME_SECRET: "realtime",
	AWS_ACCESS_KEY_ID: "object-storage",
	AWS_SECRET_ACCESS_KEY: "object-storage",
	AWS_ENDPOINT_URL_S3: "object-storage",
	AWS_REGION: "object-storage",
	NEON_AI_GATEWAY_TOKEN: "ai-gateway",
	NEON_AI_GATEWAY_BASE_URL: "ai-gateway",
};

export const serviceForEnvKey = (key: EnvPullKey): NeonService | null =>
	ENV_KEY_SERVICE[key];

/** Services that must be resolved to produce the selected env keys. */
export const servicesForEnvKeys = (
	keys: readonly EnvPullKey[],
): NeonService[] =>
	ENV_PULL_SERVICES.filter((service) =>
		keys.some((key) => serviceForEnvKey(key) === service),
	);

/** Every env var the selected services contribute, plus branch identity. */
export const envServiceKeys = (
	services: readonly NeonService[],
): Set<string> => {
	const keys = new Set<string>(BRANCH_ENV_KEYS);
	for (const service of services) {
		for (const key of SERVICE_ENV_KEYS[service]) keys.add(key);
	}
	return keys;
};

/**
 * The env vars a pull scoped to `services` may prune. Narrower than the unscoped set on
 * purpose: `env pull -s ai-gateway` says nothing about `DATABASE_URL`, so it must leave it
 * alone rather than treat its absence from this pull as "the branch no longer has it".
 */
export const ownedEnvServiceKeys = (
	services: readonly NeonService[],
): string[] => services.flatMap((service) => SERVICE_OWNED_ENV_KEYS[service]);

export const envKeysForSelection = (
	services: readonly NeonService[],
	envKeys: readonly EnvPullKey[],
): EnvPullKey[] => {
	const selected =
		services.length > 0 ? envServiceKeys(services) : new Set<string>();
	for (const key of envKeys) selected.add(key);

	const hasStorageAccessKey = selected.has(
		NEON_ENV_VAR_KEYS.storage.accessKeyId,
	);
	const hasStorageSecret = selected.has(
		NEON_ENV_VAR_KEYS.storage.secretAccessKey,
	);
	if (hasStorageAccessKey !== hasStorageSecret) {
		throw new Error(
			"AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY must be selected together: " +
				"they are two halves of one newly issued object-storage credential. " +
				"Add the missing key to --env, or use --service object-storage.",
		);
	}

	return ENV_PULL_KEYS.filter((key) => selected.has(key));
};

/**
 * Parse repeated or comma-separated `--env` values into canonical env-key order. Whitespace
 * also separates, because npm's `.ps1` shim hands an unquoted PowerShell `A,B` to the CLI as
 * the single value `A B`.
 */
export const parseEnvPullKeys = (
	raw: readonly string[],
	flag: string,
): EnvPullKey[] => {
	const names = raw
		.flatMap((value) => value.split(/[\s,]+/))
		.filter((name) => name !== "");
	const supported = `Supported values: ${ENV_PULL_KEY_HELP}.`;
	if (names.length === 0) {
		throw new Error(
			`${flag} needs at least one env variable. ${supported}`,
		);
	}

	const legacy = names.filter(isLegacyFunctionBaseUrlKey);
	if (legacy.length > 0) {
		const slug = (legacy[0] ?? "")
			.slice("NEON_FUNCTION_".length, -"_BASE_URL".length)
			.toLowerCase();
		throw new Error(
			`${legacy.join(", ")} ${legacy.length === 1 ? "is" : "are"} no longer pulled. ` +
				"Pull NEON_BRANCH_ID and NEON_FUNCTION_HOST_SUFFIX with `--service functions`, " +
				`then build the URL with \`functionBaseUrl("${slug}")\` from @neon/env.`,
		);
	}

	const unknown = names.filter(
		(name) => !ENV_PULL_KEYS.some((key) => key === name),
	);
	if (unknown.length > 0) {
		const displayNames = unknown.map(redactUnknownEnvValue);
		const suggestion = didYouMean(
			unknown.filter((name) => !name.includes("=")),
			ENV_PULL_KEYS,
		);
		throw new Error(
			`Unknown env variable${unknown.length === 1 ? "" : "s"} ${displayNames.join(", ")}.${suggestion} ${supported}`,
		);
	}

	return ENV_PULL_KEYS.filter((key) => names.includes(key));
};

const isKnownEnvPullKey = (key: string): boolean =>
	ENV_PULL_KEYS.some((supportedKey) => supportedKey === key);

const redactUnknownEnvValue = (value: string): string => {
	const separator = value.indexOf("=");
	if (separator !== -1) {
		const key = value.slice(0, separator);
		return isKnownEnvPullKey(key)
			? `${key}=<redacted>`
			: REDACTED_INVALID_VALUE;
	}
	return REDACTED_INVALID_VALUE;
};

/** Narrow yargs' array option value without accepting any other runtime shape. */
export const envPullFlagValue = (value: unknown): string[] | undefined =>
	Array.isArray(value) ? value.map(String) : undefined;
