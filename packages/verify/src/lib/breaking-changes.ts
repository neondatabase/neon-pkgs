import type { ClientBase, Pool } from "pg";

/**
 * A change that breaks code written for the schema before it. Without `column` it is about the
 * table. Names are the ones from before the migrations, quoted where SQL needs it.
 */
export type BreakingChange =
	| { change: "removed"; table: string; column?: string }
	| { change: "renamed"; table: string; column?: string; to: string }
	/** The new type does not take or return every value the way the old one did. */
	| {
			change: "retyped";
			table: string;
			column: string;
			from: string;
			to: string;
	  }
	/** An insert has to set the column now: it is `NOT NULL` and has no default. */
	| { change: "required"; table: string; column: string };

export interface Column {
	id: number;
	/** Quoted where SQL needs it. */
	label: string;
	required: boolean;
	/** As in SQL. A migration that sets the search path changes how it reads. */
	type: string;
	/** Schema and name of the type, without a length or precision. */
	base: string;
	/** `-1` without a length or precision. */
	modifier: number;
	/** The values of an enum, or of the enum in an array. */
	values: string[] | null;
}

export interface Table {
	id: string;
	label: string;
	schema: string;
	/** False for a view, which can stand in for a table that was renamed. */
	isTable: boolean;
	columns: Map<string, Column>;
}

/** What `readSchema` returns. Its content can change in any release. */
export type Schema = ReadonlyMap<string, Table>;

/**
 * The tables and columns that code can use by name, for the `deployed` option of
 * `rehearseMigration`. A partition is left out, because code reaches it through its table.
 */
export async function readSchema(client: Pool | ClientBase): Promise<Schema> {
	const { rows } = await client.query<{
		id: string;
		schema: string;
		table: string;
		schemaLabel: string;
		tableLabel: string;
		isTable: boolean;
		columns: (Column & { name: string })[];
	}>(`
		SELECT c.oid::text AS id, n.nspname AS schema, c.relname AS "table",
			quote_ident(n.nspname) AS "schemaLabel", quote_ident(c.relname) AS "tableLabel",
			c.relkind IN ('r', 'p') AS "isTable",
			(
				SELECT coalesce(json_agg(json_build_object(
					'id', a.attnum,
					'name', a.attname,
					'label', quote_ident(a.attname),
					'required', (a.attnotnull OR t.typnotnull)
						AND NOT a.atthasdef AND a.attidentity = '' AND t.typdefault IS NULL,
					'type', format_type(a.atttypid, a.atttypmod),
					'base', concat(t.typnamespace::regnamespace, '.', t.typname),
					'modifier', a.atttypmod,
					'values', (
						SELECT json_agg(e.enumlabel ORDER BY e.enumsortorder) FROM pg_enum AS e
						WHERE e.enumtypid IN (t.oid, t.typelem)
					)
				) ORDER BY a.attnum), '[]')
				FROM pg_attribute AS a JOIN pg_type AS t ON t.oid = a.atttypid
				WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
			) AS columns
		FROM pg_class AS c JOIN pg_namespace AS n ON n.oid = c.relnamespace
		WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND NOT c.relispartition
			AND n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
	`);
	return new Map(
		rows.map(
			({
				id,
				schema,
				table,
				schemaLabel,
				tableLabel,
				isTable,
				columns,
			}) => [
				JSON.stringify([schema, table]),
				{
					id,
					schema,
					isTable,
					label:
						schema === "public"
							? tableLabel
							: `${schemaLabel}.${tableLabel}`,
					columns: new Map(
						columns.map((column) => [column.name, column]),
					),
				},
			],
		),
	);
}

/** What code written for `before` can't use in `after`, by the object it is about. */
export function breakingChanges(
	before: Schema,
	after: Schema,
): Map<string, BreakingChange> {
	const found = new Map<string, BreakingChange>();
	const tablesById = new Map([...after.values()].map((t) => [t.id, t]));
	for (const [key, old] of before) {
		if (!old.isTable) continue;
		const table = old.label;
		const current = after.get(key);
		if (!current) {
			const renamed = tablesById.get(old.id);
			found.set(
				`${key} gone`,
				renamed
					? { change: "renamed", table, to: renamed.label }
					: { change: "removed", table },
			);
			continue;
		}
		const columnsById =
			current.id === old.id
				? new Map([...current.columns.values()].map((c) => [c.id, c]))
				: undefined;
		for (const [name, was] of old.columns) {
			const column = was.label;
			const is = current.columns.get(name);
			const at = `${key} ${JSON.stringify(name)}`;
			if (!is) {
				const renamed = columnsById?.get(was.id);
				found.set(
					`${at} gone`,
					renamed
						? {
								change: "renamed",
								table,
								column,
								to: renamed.label,
							}
						: { change: "removed", table, column },
				);
				continue;
			}
			if (!isCompatible(was, is)) {
				const [from, to] =
					was.type === is.type
						? [withValues(was), withValues(is)]
						: [was.type, is.type];
				found.set(`${at} retyped`, {
					change: "retyped",
					table,
					column,
					from,
					to,
				});
			}
			if (is.required && !was.required) {
				found.set(`${at} required`, {
					change: "required",
					table,
					column,
				});
			}
		}
		for (const [name, { id, label, required }] of current.columns) {
			if (!required || old.columns.has(name)) continue;
			// A renamed column is reported once, under its old name.
			const wasThere = [...old.columns.values()].some((c) => c.id === id);
			if (current.id === old.id && wasThere) continue;
			found.set(`${key} ${JSON.stringify(name)} required`, {
				change: "required",
				table,
				column: label,
			});
		}
	}
	return found;
}

const withValues = ({ type, values }: Column) =>
	values ? `${type} (${values.join(", ")})` : type;

/** Types whose values a client reads and writes the same way, from narrow to wide. */
const WIDER: Record<string, string> = {
	"pg_catalog.int2": "pg_catalog.int4",
	"pg_catalog.float4": "pg_catalog.float8",
	"pg_catalog.varchar": "pg_catalog.text",
};

function isCompatible(was: Column, is: Column): boolean {
	if (was.values && is.values) {
		const values = new Set(is.values);
		return was.base === is.base && was.values.every((v) => values.has(v));
	}
	if (WIDER[was.base] === is.base) return true;
	if (was.base !== is.base) return false;
	if (is.modifier === was.modifier || is.modifier === -1) return true;
	if (was.modifier === -1 || is.modifier < was.modifier) return false;
	// The low bits of the modifier of a numeric are its scale.
	return was.base === "pg_catalog.numeric"
		? (is.modifier - 4) % 65_536 === (was.modifier - 4) % 65_536
		: GROWS.test(was.base);
}

/** A larger length or precision of these holds every value of a smaller one. */
const GROWS =
	/^pg_catalog\.(?:varchar|varbit|time|timetz|timestamp|timestamptz)$/;
