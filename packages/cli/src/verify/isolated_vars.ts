import { NEON_ENV_VAR_KEYS } from "@neon-internals/env-core/env";

const ID = "((?:ep|br)-[a-z]+-[a-z]+-(?:[a-z0-9]{8}|[0-9]{6,}))";
/** Where the ID of a compute or branch leads to it: as a whole value, in a host, or as an option. */
const NEON_IDS = [
	`^${ID}(?:-pooler)?$`,
	`(?:(?<![a-z0-9])|(?<=%[0-9a-f]{2}))${ID}(?=(?:-[a-z0-9-]+)?\\.[a-z0-9.-]+\\.neon\\.(?:tech|build)\\b)`,
	`(?:endpoint|project)(?:=|%3d)${ID}`,
].map((pattern) => new RegExp(pattern, "gi"));

/**
 * What a variable that leads to another branch is set to. Not unset or empty, because a test setup
 * that loads the dotenv files again fills in what is unset, and dotenv-expand what is empty.
 * `.invalid` never resolves, so the error of a connection names the reason.
 */
const blocked = (value: string): string => {
	const [scheme] = /^[a-z][a-z0-9+.-]*:\/\//i.exec(value) ?? [];
	return scheme
		? `${scheme}blocked-by-neon-verify.invalid`
		: "blocked-by-neon-verify";
};

/** A shorter one, such as "test" or "postgres", can be part of a value about something else. */
const MIN_CREDENTIAL_LENGTH = 10;

/** Not secret, and short or shared enough to be part of a value that is about something else. */
const DESCRIPTIVE = new Set<string>([
	...Object.values(NEON_ENV_VAR_KEYS.branch),
	NEON_ENV_VAR_KEYS.storage.region,
]);

type Variables = NodeJS.Dict<string>;

/** `vars` with the database, role and password of `connection` in the connection strings. */
export const withConnection = (
	vars: Record<string, string>,
	{ pathname, username, password }: URL,
): Record<string, string> => {
	const changed = { ...vars };
	for (const key of Object.values(NEON_ENV_VAR_KEYS.postgres)) {
		const value = vars[key];
		if (value === undefined) continue;
		const url = new URL(value);
		changed[key] = Object.assign(url, {
			pathname,
			username,
			password,
		}).href;
	}
	return changed;
};

const idsIn = (value: string): string[] =>
	NEON_IDS.flatMap((pattern) =>
		[...value.matchAll(pattern)].map(([, id = ""]) => id.toLowerCase()),
	);

/** Of a Neon connection string only: a local one can be as short as "test". */
const passwordIn = (value: string): string[] =>
	idsIn(value).length > 0 && URL.canParse(value)
		? [decodeURIComponent(new URL(value).password)].filter(Boolean)
		: [];

/** `value` with references such as `${HOST}` resolved, as dotenv-expand does. */
const expand = (value: string, vars: Variables, depth = 5): string => {
	const next = value.replace(
		/\$(?:\{(\w+)(?::?-([^}]*))?\}|(\w+))/g,
		(_, braced?: string, fallback?: string, bare?: string) =>
			vars[braced ?? bare ?? ""] || fallback || "",
	);
	return next === value || depth === 0 ? next : expand(next, vars, depth - 1);
};

/**
 * `vars` of the branch that the tests run on, and a {@link blocked} value for each of the
 * project's variables that reaches another branch: the `stale` ones, which Neon sets, and any
 * other that names another compute or branch, or repeats one of `credentials` or a credential
 * that `vars` replaces. `project` is what the tests would get. When only another one of `loads`
 * leads elsewhere, its variable keeps the value from `project`.
 */
export const isolatedVars = (
	project: Variables,
	vars: Record<string, string>,
	other: {
		stale: readonly string[];
		credentials: readonly string[];
		/** What each load of dotenv files gives, with references that count within that load. */
		loads?: readonly Variables[];
		/** The computes of the branch, which can have more than the one in `vars`. */
		computes?: readonly string[];
	},
): { vars: Record<string, string>; blocked: string[] } => {
	const { stale, loads = [], computes = [] } = other;
	const values = Object.values(vars).join("\n");
	const own = new Set([...Object.values(vars).flatMap(idsIn), ...computes]);
	const namesAnother = (value: string) =>
		idsIn(value).some((id) => !own.has(id));
	const credentials = [...Object.keys(vars), ...stale]
		.filter((key) => !DESCRIPTIVE.has(key))
		.flatMap((key) =>
			[project, ...loads].flatMap((source) => {
				const value = source[key];
				// The same connection can be written differently, such as with another sslmode.
				return value &&
					value !== vars[key] &&
					(URL.canParse(value)
						? namesAnother(value)
						: idsIn(value).length === 0 || namesAnother(value))
					? [value, ...passwordIn(value)]
					: [];
			}),
		)
		.filter((credential) => credential.length >= MIN_CREDENTIAL_LENGTH)
		.concat(other.credentials)
		// A branch starts with the passwords of its parent, so both can have the same one.
		.filter((credential) => credential && !values.includes(credential));
	const leadsElsewhere = (key: string, value: string, source: Variables) =>
		stale.includes(key) ||
		// Loaders differ in whether the environment or the file wins for a reference.
		[
			value,
			expand(value, { ...source, ...project }),
			expand(value, { ...project, ...source }),
		].some(
			(text) =>
				namesAnother(text) ||
				credentials.some((credential) => text.includes(credential)),
		);
	const changed = new Map<string, string>();
	const names = new Set<string>();
	for (const source of [project, ...loads]) {
		for (const [key, value] of Object.entries(source)) {
			if (vars[key] !== undefined || !value) continue;
			if (!leadsElsewhere(key, value, source)) continue;
			const used = project[key];
			if (used && !leadsElsewhere(key, used, project)) {
				changed.set(key, used);
				continue;
			}
			changed.set(key, blocked(used || value));
			names.add(key);
		}
	}
	return {
		vars: { ...Object.fromEntries(changed), ...vars },
		blocked: [...names],
	};
};
