import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createPaginationOrdering } from "../dist/client.js";
import { bindPaginationOrdering } from "../dist/client/pagination/ordering.js";
import { createParserRegistry } from "../dist/client/postgres/parsers.js";

const rows = [
	{ id: 1, priority: 2, rank: 4, flag: true, name: "𐀀", label: "𐀀", token: "00000000-0000-0000-0000-000000000001" },
	{ id: 2, priority: 2, rank: 4, flag: false, name: "\ue000", label: "\ue000", token: "00000000-0000-0000-0000-000000000002" },
	{ id: 3, priority: null, rank: null, flag: null, name: "a", label: "a", token: null },
	{ id: 4, priority: 1, rank: 2, flag: true, name: "ä", label: "ä", token: "00000000-0000-0000-0000-000000000004" },
	{ id: 5, priority: null, rank: null, flag: false, name: null, label: null, token: "00000000-0000-0000-0000-000000000005" },
	{ id: 6, priority: -1, rank: -2, flag: null, name: "a", label: "a", token: "00000000-0000-0000-0000-000000000006" },
];
const projected = rows.map((row) => ({
	...row,
	'quoted"name': row.name,
	"computed rank": row.rank === null ? null : row.rank + row.id,
}));
const columns = Object.entries({
	id: 23, priority: 21, rank: 23, flag: 16, name: 25, label: 1043,
	token: 2950, 'quoted"name': 25, "computed rank": 23,
}).map(([name, type_oid]) => ({ name, type_oid, typmod: -1, codec: "pg_text" }));
const orderings = [];
for (const column of ["priority", "rank", "flag", "name", "label", "token", 'quoted"name', "computed rank"]) {
	for (const direction of ["asc", "desc"]) {
		for (const nulls of ["first", "last"]) {
			orderings.push({
				label: `${column}-${direction}-nulls-${nulls}`,
				ordering: [{ column, direction, nulls }, { column: "id" }],
			});
		}
	}
}
orderings.push({
	label: "mixed-three-column-ordering",
	ordering: [
		{ column: "flag", direction: "desc", nulls: "last" },
		{ column: "priority", direction: "asc", nulls: "first" },
		{ column: "id", direction: "desc" },
	],
});
const suites = orderings.map(({ label, ordering }) => {
	const order = bindPaginationOrdering(createPaginationOrdering(ordering), columns, createParserRegistry(undefined));
	const sorted = [...projected].sort(order.compare);
	return {
		label,
		ordering,
		cases: [null, ...sorted].map((after) => ({
			afterId: after?.id ?? null,
			expected: sorted.filter((row) => after === null || order.compare(row, after) > 0).slice(0, 2).map((row) => String(row.id)),
		})),
	};
});
const path = process.argv[2] ?? fileURLToPath(new URL("../fixtures/pagination-conformance.json", import.meta.url));
await writeFile(path, `${JSON.stringify({ oracle: "@neon/realtime createPaginationOrdering v1", pageSize: 2, rows, suites }, null, 2)}\n`);
console.log(`Wrote ${suites.length * 7} PostgreSQL pagination parity cases to ${path}`);
