import { NEON_ENV_VAR_KEYS } from "@neon-internals/env-core/env";

/** Of a compute or branch, also on its own or in `options=endpoint%3D…`. */
const NEON_ID =
	/(?:(?<![a-z0-9])|(?<=%3d))(?:ep|br)-[a-z]+-[a-z]+-[a-z0-9]{6,}(?![a-z0-9])/gi;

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
	(value.match(NEON_ID) ?? []).map((id) => id.toLowerCase());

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
 * `vars` of the branch that the tests run on, and an empty value for each of the project's
 * variables that reaches another branch: the `stale` ones, which Neon sets, and any other that
 * names another compute or branch, or repeats one of `credentials` or a credential that `vars`
 * replaces. Empty instead of unset, because a test setup that loads the dotenv files again only
 * fills in what is unset. `project` is what the tests would get. When only another one of `files`
 * leads elsewhere, its variable keeps the value from `project`.
 */
export const isolatedVars = (
	project: Variables,
	vars: Record<string, string>,
	other: {
		stale: readonly string[];
		credentials: readonly string[];
		files?: readonly Variables[];
		/** The computes of the branch, which can have more than the one in `vars`. */
		computes?: readonly string[];
	},
): { vars: Record<string, string>; emptied: string[] } => {
	const { stale, files = [], computes = [] } = other;
	const values = Object.values(vars).join("\n");
	const own = new Set([...idsIn(values), ...computes]);
	const namesAnother = (value: string) =>
		idsIn(value).some((id) => !own.has(id));
	const credentials = [...Object.keys(vars), ...stale]
		.filter((key) => !DESCRIPTIVE.has(key))
		.flatMap((key) =>
			[project, ...files].flatMap((source) => {
				const value = source[key];
				// The same connection can be written differently, such as with another sslmode.
				return value &&
					value !== vars[key] &&
					(idsIn(value).length === 0 || namesAnother(value))
					? [value, ...passwordIn(value)]
					: [];
			}),
		)
		.concat(other.credentials)
		// A branch starts with the passwords of its parent, so both can have the same one.
		.filter((credential) => credential && !values.includes(credential));
	const references = Object.assign({}, ...files, project);
	const leadsElsewhere = (key: string, value: string) =>
		stale.includes(key) ||
		[value, expand(value, references)].some(
			(text) =>
				namesAnother(text) ||
				credentials.some((credential) => text.includes(credential)),
		);
	const changed = new Map<string, string>();
	for (const source of [project, ...files]) {
		for (const [key, value] of Object.entries(source)) {
			if (vars[key] !== undefined || !value) continue;
			if (!leadsElsewhere(key, value)) continue;
			const used = project[key];
			changed.set(key, used && !leadsElsewhere(key, used) ? used : "");
		}
	}
	return {
		vars: { ...Object.fromEntries(changed), ...vars },
		emptied: [...changed].flatMap(([key, value]) =>
			value === "" ? [key] : [],
		),
	};
};
