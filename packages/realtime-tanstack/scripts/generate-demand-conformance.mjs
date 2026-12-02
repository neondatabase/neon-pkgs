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
const id = ref("id"), big = ref("big"), name = ref("name"), nullable = ref("nullable");
const compare = (expression, literal) => f("eq", expression, val(literal));
// Only operands with a shared PostgreSQL/TanStack comparison contract belong
// here. This oracle deliberately makes no claim about arbitrary collation,
// decimal-string ordering, temporal formats, or JavaScript overflow semantics.
const rows = [
 { id: 1, big: 2n, name: "one", score: 10, nullable: null, active: false, tags:["one",null], ids:[1n,null], happened:"2026-01-01 00:00:00.123456+00" },
 { id: 2, big: 10n, name: "two", score: 20, nullable: 2, active: true, tags:["two",null], ids:[2n,null], happened:"2026-01-01 00:00:00.123457+00" },
 { id: 3, big: 3n, name: "three", score: 30, nullable: 3, active: true, tags:["three",null], ids:[3n,null], happened:"2026-01-01 00:00:00.123458+00" },
];
const cases = [];
const where = (label, expression) => cases.push({ label, read: { where: expression, orderBy: [{ expression: id, compareOptions: { direction: "asc", nulls: "last", stringSort: "lexical" } }] } });
for (const op of ["eq", "gt", "gte", "lt", "lte"]) where(op, f(op, id, val(2)));
where("and", f("and", f("gt", id, val(1)), f("lt", id, val(3))));
where("or", f("or", compare(id, 1), compare(id, 3)));
where("not", f("not", compare(id, 2)));
where("isNull", f("isNull", nullable));
where("isUndefined", f("isUndefined", nullable));
where("isUndefined-literal", f("isUndefined", val("validated despite folding")));
where("upper", compare(f("upper", name), "ONE"));
where("lower", compare(f("lower", name), "one"));
where("length", compare(f("length", name), 3));
where("length-null-text", compare(f("length", f("caseWhen", f("isNull", nullable), val(null), name)), 0));
where("length-null-literal", compare(f("length", val(null)), 0));
where("concat", compare(f("concat", name, val("!")), "one!"));
where("concat-empty", compare(f("concat"), ""));
where("concat-boolean-column-true", compare(f("concat", ref("active")), "true"));
where("concat-boolean-column-false", compare(f("concat", ref("active")), "false"));
where("concat-boolean-literal-true", compare(f("concat", val(true)), "true"));
where("concat-boolean-literal-false", compare(f("concat", val(false)), "false"));
where("concat-mixed-scalars", compare(f("concat", val("x"), val(1.5), val(9007199254740993n), val(true), val(null)), "x1.59007199254740993true"));
where("add", compare(f("add", id, val(1)), 2));
where("subtract", compare(f("subtract", id, val(1)), 1));
where("multiply", compare(f("multiply", id, val(2)), 6));
where("divide", compare(f("divide", id, val(2)), 1.5));
where("divide-zero", f("isNull", f("divide", id, val(0))));
where("arithmetic-null", compare(f("add", nullable, val(1)), 1));
where("coalesce", compare(f("coalesce", nullable, val(10)), 10));
where("caseWhen", compare(f("caseWhen", f("gt", id, val(1)), val("yes"), val("no")), "no"));
where("in", f("in", big, val([2n, null])));
where("not-in-with-null-list-entry", f("not", f("in", big, val([2n, null]))));
where("in-array-column", f("in", big, ref("ids")));
where("in-literal-array-column", f("in", val("one"), ref("tags")));
where("in-literal-list", f("in", val("one"), val(["one", null])));
where("in-literal-empty-list", f("in", val("one"), val([])));
where("in-literal-null-right", f("in", val("one"), val(null)));
where("in-literal-non-array", f("in", val("one"), val("one")));
where("in-empty-null-left", f("in", nullable, val([])));
where("not-in-empty-null-left", f("not", f("in", nullable, val([]))));
where("in-null-right", f("in", id, val(null)));
where("like", f("like", name, val("t%")));
where("ilike", f("ilike", name, val("ONE%")));
for (const op of ["like", "ilike"]) {
 where(`${op}-literal-backslash`, f(op, val("a\\b"), val("a\\b")));
 where(`${op}-trailing-backslash`, f(op, val("a\\"), val("a\\")));
 where(`${op}-backslash-wildcard`, f(op, val("a\\b"), val("a\\%")));
}
where("bigint-comparison", f("gt", big, val(2n)));
where("null-comparison", f("eq", id, val(null)));
where("timestamp-microsecond-equality", compare(ref("happened"), "2026-01-01 00:00:00.123456+00"));
where("timestamp-microsecond-continuation", f("gt", ref("happened"), val("2026-01-01 00:00:00.123456+00")));
for (const column of ["big", "score", "name", "happened", "active"]) {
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
