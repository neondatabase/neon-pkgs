// Development-only oracle: exercise the pinned TanStack evaluator, not a copy
// of its semantics. PostgreSQL consumes the resulting SDK SQL and expected IDs.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { IR } from "@tanstack/db";
import { compileSingleRowExpression } from "../node_modules/@tanstack/db/dist/esm/query/compiler/evaluators.js";
import { ascComparator, descComparator } from "../node_modules/@tanstack/db/dist/esm/utils/comparison.js";
import { encodeSubsetDemand, decodeSubsetDemand } from "../dist/subset-demand/codec.js";
import { compileSubsetRead } from "../dist/subset-demand/sql.js";

const ref = (name) => new IR.PropRef([name]);
const val = (value) => new IR.Value(value);
const f = (name, ...args) => new IR.Func(name, args);
const id = ref("id"), small = ref("small"), big = ref("big"), name = ref("name"), padded = ref("padded");
const compare = (expression, literal) => f("eq", expression, val(literal));
const rows = [
  { id: 1, big: "2", decimal: "2", name: "\u{10000}", small: 0.1, padded: "one     ", ids: ["1", null], happened: new Date(1767225600000) },
  { id: 2, big: "10", decimal: "10", name: "\ue000", small: null, padded: "two     ", ids: ["2", null], happened: Infinity },
  { id: 3, big: "3", decimal: "3", name: "a", small: null, padded: "three   ", ids: ["3", null], happened: -Infinity },
];
const cases = [];
const where = (label, expression) => cases.push({ label, read: { where: expression, orderBy: [{ expression: id, compareOptions: { direction: "asc", nulls: "last", stringSort: "lexical" } }] } });
for (const op of ["eq", "gt", "gte", "lt", "lte"]) where(op, f(op, id, val(2)));
where("and", f("and", f("gt", id, val(1)), f("lt", id, val(3))));
where("or", f("or", compare(id, 1), compare(id, 3)));
where("not", f("not", compare(id, 2)));
where("isNull", f("isNull", small));
where("isUndefined", f("isUndefined", small));
where("isUndefined-literal", f("isUndefined", val("typed after folding")));
where("upper", compare(f("upper", padded), "ONE     "));
where("lower", compare(f("lower", padded), "one     "));
where("upper-number-pass-through", compare(f("upper", small), 0.1));
where("length", compare(f("length", name), 2));
where("length-array", compare(f("length", ref("ids")), 2));
where("length-number", compare(f("length", id), 0));
where("concat", compare(f("concat", padded, val("!")), "one     !"));
where("concat-nulls", compare(f("concat", val(null), padded, val(false), val(123n)), "one     false123"));
where("add", compare(f("add", small, small), 0.2));
where("subtract", compare(f("subtract", id, val(1)), 1));
where("multiply", compare(f("multiply", id, val(2)), 6));
where("divide", compare(f("divide", id, val(2)), 1.5));
where("divide-zero", f("isNull", f("divide", id, val(0))));
where("arithmetic-null", compare(f("add", small, val(1)), 1));
where("arithmetic-overflow", f("gt", f("multiply", val(1e308), val(1e308)), val(0)));
where("arithmetic-underflow", compare(f("multiply", val(1e-300), val(1e-300)), 0));
where("coalesce", compare(f("coalesce", small, val(10)), 10));
where("caseWhen", compare(f("caseWhen", f("gt", id, val(1)), val("yes"), val("no")), "no"));
where("in", f("in", big, val(["2", null])));
where("not-in-with-null-list-entry", f("not", f("in", big, val(["2", null]))));
where("in-array-column", f("in", big, ref("ids")));
where("in-empty-null-left", f("in", small, val([])));
where("not-in-empty-null-left", f("not", f("in", small, val([]))));
where("in-mixed-kinds", f("in", big, val([2, "3", null])));
where("in-null-right", f("in", id, val(null)));
where("like", f("like", name, val("__")));
where("like-one-code-unit", f("like", name, val("_")));
where("like-backslash-is-literal", f("like", val("a\\b"), val("a\\b")));
where("ilike", f("ilike", padded, val("ONE%")));
where("cross-kind-equality", compare(big, 2));
where("lexical-relation", f("gt", big, val("2")));
where("null-comparison", f("eq", id, val(null)));
where("timestamp-millisecond-equality", compare(ref("happened"), new Date(1767225600000)));
where("timestamp-millisecond-continuation", f("gt", ref("happened"), val(new Date(1767225600000))));
for (const column of ["big", "decimal", "name", "happened"]) {
  for (const direction of ["asc", "desc"]) cases.push({ label: `sort-${column}-${direction}`, read: { orderBy: [{ expression: ref(column), compareOptions: { direction, nulls: "last", stringSort: "lexical" } }], limit: 2 } });
}
cases.push({ label: "zero-bound", read: { limit: 0 } });
cases.push({ label: "offset", read: { orderBy: [{ expression: id, compareOptions: { direction: "asc", nulls: "last" } }], limit: 1, offset: 1 } });

const output = cases.map(({ label, read }) => {
  const payload = encodeSubsetDemand(read);
  const normalized = decodeSubsetDemand(JSON.parse(JSON.stringify(payload)));
  const test = read.where && compileSingleRowExpression(read.where);
  let result = rows.filter((row) => !test || test(row) === true);
  if (read.orderBy) result.sort((a, b) => {
    for (const term of read.orderBy) {
      const evaluate = compileSingleRowExpression(term.expression);
      const comparator = term.compareOptions.direction === "asc" ? ascComparator : descComparator;
      const comparison = comparator(evaluate(a), evaluate(b), term.compareOptions);
      if (comparison) return comparison;
    }
    return 0;
  });
  result = result.slice(read.offset ?? 0);
  if (read.limit !== undefined) result = result.slice(0, read.limit);
  const compiled = compileSubsetRead(normalized);
  return { label, payload, sql: compiled.sql, parameters: compiled.parameters, expected: result.map((row) => String(row.id)) };
});
const path = process.argv[2] ?? fileURLToPath(new URL("../fixtures/demand-conformance.json", import.meta.url));
mkdirSync(dirname(path), { recursive: true });
writeFileSync(path, `${JSON.stringify({ oracle: "@tanstack/db@1.0.0-rc.1.1", cases: output }, null, 2)}\n`);
console.log(`Wrote ${output.length} demand fixtures to ${path}`);
