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
	/** Schema and name of the type below any domain and array. */
	base: string;
	/** 1 for an array, and 2 for one of a domain, which clients do not parse. */
	array: 0 | 1 | 2;
	/** `-1` without a length or precision. */
	modifier: number;
	/** `base` as in SQL, with its length or precision. */
	below: string;
	/** The values of an enum, also of one in an array or a domain. */
	values: string[] | null;
}

export interface Table {
	id: string;
	label: string;
	schema: string;
	/**
	 * False for a view and a partition. They can stand in for a table that was there before,
	 * and nothing reports it when they go.
	 */
	isTable: boolean;
	columns: Map<string, Column>;
}

/** What `readSchema` returns. Its content can change in any release. */
export type Schema = ReadonlyMap<string, Table>;

/**
 * The tables and columns that code can use by name, for the `deployed` option of
 * `rehearseMigration`.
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
		WITH RECURSIVE
			part (type, oid, modifier, "array") AS (
				SELECT atttypid, atttypid, -1, 0 FROM pg_attribute WHERE attnum > 0 GROUP BY 1
				UNION ALL
				SELECT part.type, inner_type.oid,
					CASE WHEN t.typbasetype <> 0 THEN t.typtypmod ELSE part.modifier END,
					CASE
						WHEN t.typbasetype = 0 THEN 1
						WHEN part."array" > 0 THEN 2
						ELSE 0
					END
				FROM part JOIN pg_type AS t ON t.oid = part.oid
					JOIN pg_type AS inner_type ON inner_type.oid = CASE
						WHEN t.typbasetype <> 0 THEN t.typbasetype
						WHEN t.typcategory = 'A' THEN t.typelem
					END
			),
			required AS MATERIALIZED (
				SELECT DISTINCT part.type FROM part JOIN pg_type AS t ON t.oid = part.oid
				WHERE t.typnotnull AND part."array" = 0
			),
			value AS MATERIALIZED (
				SELECT part.*, concat(t.typnamespace::regnamespace, '.', t.typname) AS base,
					(
						SELECT json_agg(enumlabel ORDER BY enumsortorder) FROM pg_enum
						WHERE enumtypid = t.oid
					) AS "values"
				FROM part JOIN pg_type AS t ON t.oid = part.oid
				WHERE t.typbasetype = 0 AND (t.typcategory <> 'A' OR t.typelem = 0)
			)
		SELECT c.oid::text AS id, n.nspname AS schema, c.relname AS "table",
			quote_ident(n.nspname) AS "schemaLabel", quote_ident(c.relname) AS "tableLabel",
			c.relkind IN ('r', 'p') AND NOT c.relispartition AS "isTable",
			coalesce(json_agg(json_build_object(
				'id', a.attnum,
				'name', a.attname,
				'label', quote_ident(a.attname),
				'required', (a.attnotnull OR required.type IS NOT NULL)
					AND NOT a.atthasdef AND a.attidentity = '' AND t.typdefault IS NULL,
				'type', format_type(a.atttypid, a.atttypmod),
				'base', value.base,
				'array', value."array",
				'modifier', greatest(a.atttypmod, value.modifier),
				'below', format_type(value.oid, greatest(a.atttypmod, value.modifier)),
				'values', value."values"
			) ORDER BY a.attnum) FILTER (WHERE value.oid IS NOT NULL), '[]') AS columns
		FROM pg_class AS c JOIN pg_namespace AS n ON n.oid = c.relnamespace
			LEFT JOIN pg_attribute AS a
				ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
			LEFT JOIN pg_type AS t ON t.oid = a.atttypid
			LEFT JOIN required ON required.type = t.oid
			LEFT JOIN value ON value.type = t.oid
		WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f')
			AND n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
		GROUP BY c.oid, n.nspname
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
						? [inDetail(was), inDetail(is)]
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

const inDetail = ({ type, below, values }: Column) =>
	`${type} (${values?.join(", ") ?? below})`;

/** Types whose values a client reads and writes the same way, from narrow to wide. */
const WIDER: Record<string, string> = {
	"pg_catalog.int2": "pg_catalog.int4",
	"pg_catalog.float4": "pg_catalog.float8",
	"pg_catalog.varchar": "pg_catalog.text",
};

function isCompatible(was: Column, is: Column): boolean {
	if (was.array !== is.array) return false;
	// Whatever the enum is called: a client sends and gets its values as text.
	if (was.values && is.values) {
		const values = new Set(is.values);
		return was.values.every((value) => values.has(value));
	}
	if (WIDER[was.base] === is.base) return true;
	const hasNoLimit = is.modifier === -1;
	if (WIDER[is.base] === was.base) {
		return is.base === "pg_catalog.varchar" && hasNoLimit;
	}
	if (was.base !== is.base) return false;
	if (hasNoLimit || is.modifier === was.modifier) return true;
	if (TEMPORAL.test(is.base)) {
		return is.modifier >= (was.modifier === -1 ? 6 : was.modifier);
	}
	if (was.modifier === -1 || is.modifier < was.modifier) return false;
	if (is.base === "pg_catalog.numeric") {
		// The low bits are the scale.
		return (is.modifier - 4) % 65_536 === (was.modifier - 4) % 65_536;
	}
	return is.base === "pg_catalog.varchar" || is.base === "pg_catalog.varbit";
}

/** Their modifier is the number of digits of a second, 6 when there is none. */
const TEMPORAL = /^pg_catalog\.time(?:stamp)?(?:tz)?$/;
