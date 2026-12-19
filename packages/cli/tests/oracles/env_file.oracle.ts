/*
This oracle owns the dotenv file that `neon env pull` writes through `mergeEnvFile` and that
`neon dev`, `env pull` and `functions new` read back through `readEnvFile`. It owns
`src/env_file.ts#mergeEnvFile` and `src/env_file.ts#readEnvFile`.

```ts
mergeEnvFile(".env.local", { DATABASE_URL: url })   // → every DATABASE_URL assignment, in place, carries url
mergeEnvFile(path, updates, { managedKeys })        // → every other line kept byte for byte, in order
readEnvFile(path) after mergeEnvFile(path, { K: v }) // → { K: v } for every string v
readEnvFile(crlfFile)                                // → exactly the assigned keys, the same map as the LF file
mergeEnvFile twice with the same updates             // → the same file as once
mergeEnvFile(path, updates, { managedKeys })        // → { written: the pulled keys, removed: the pruned keys }
```

Why does a pull that reports `DATABASE_URL` as written leave the app on the old branch? Because
`.env.local` can hold `DATABASE_URL` twice, every dotenv reader takes the last one, and a merge
that rewrites only the first leaves the stale one in charge. And why must the merge not rewrite
every line that starts with `DATABASE_URL=`? Because a multi-line double-quoted value, such as a
note or a certificate, can hold such a line, and it belongs to the value around it.

Three parts make the behavior necessary. The pulled keys are the `updates` a pull writes. The
managed keys are the Neon-owned keys a pull prunes when the branch no longer has them. An
assignment is one `KEY=value` entry: one line, or several when a double-quoted value spans lines.
The user lines are every line outside an assignment of a pulled or managed key.

The laws:

- Round trip: for every env var name and every JavaScript string without lone surrogates,
  `readEnvFile` returns the value `mergeEnvFile` wrote, and the file holds no raw carriage return,
  which dotenv would read as a line break. `readEnvFile`'s JSDoc says it reads "the quoting
  mergeEnvFile writes"; `formatLine` writes line breaks as `\n` / `\r` "so every value stays on
  one line". A caller sees a broken value or a missing key when it fails.
- Pulled values win: for every file, pull and set of managed keys, each assignment of a pulled
  key is replaced in place by one line carrying the pulled value, pulled keys the file does not
  assign are appended in the order given, and no assignment remains for a managed key that was
  not pulled. `mergeEnvFile`'s JSDoc: "Keys present in both are updated in place; keys only in
  `updates` are appended"; `env pull` prunes "any Neon-owned vars the branch no longer has".
- User lines untouched: for every file and pull, each user line survives byte for byte and in
  order; only blank lines at the end of the file may go. `MergeEnvOptions`: "a user's own lines
  are never touched"; `mergeEnvFile` preserves "comments, blank lines, unrelated keys" and "the
  file's existing order".
- Either line ending: for every file, `readEnvFile` returns exactly the keys the file assigns,
  each key assigned once with its value, and the same map whether lines end in LF or CRLF. A `#`
  comment after a value is not part of it: after the closing quote of a quoted value, and after
  whitespace in any other value, so `KEY="v" # note` reads `v` and `PORT=587 # TLS` reads `587`,
  while `p#ss` stays `p#ss`. A value the line wraps in matching quotes reads whole when a quote
  inside it closes early: `TEXT='It's #1'` reads `It's #1`. Its JSDoc: "Comments, blank lines, and non-assignment lines are
  ignored"; `neon dev` runs on Windows. A path with no file throws `Env file not found: <path>`,
  so a mistyped `--env` fails loudly. Decision by Andre Landgraf (GitHub andrelandgraf),
  2026-12-18: `neon deploy --env` reads a trailing comment the way dotenv and `node --env-file`
  do (#1441), and a `#` that no whitespace precedes stays in a bare value.
- Same pull twice: for every file and pull, merging the same pull twice gives the same file as
  merging it once. "The values a pull writes have to survive the next pull" (`env.test.ts`).
- Reported keys: for every file and pull, `written` holds exactly the pulled keys and `removed`
  exactly the managed keys that were not pulled and had an assignment. `mergeEnvFile` "Returns
  the keys written and the (managed) keys removed", and `env pull` prints both.

The model reads only the generated plan: each user line's kind, key, value and layout, and the
pull. It renders the file and predicts, line by line, which lines stay, where each pulled line
lands, which keys are appended, the keys `readEnvFile` returns, and the singly assigned values.
The driver writes the rendered file to a temporary directory, calls `mergeEnvFile` and
`readEnvFile`, and records the file's text, the keys `mergeEnvFile` reports, and the map read
back. Only the check decodes a written line: double quotes with `\"`, `\\`, `\n` and `\r`
escapes, single quotes taken literally, bare values trimmed.

Limits: values with lone surrogates cannot be written to a UTF-8 file, so no history holds one.
Names outside `[A-Za-z_][A-Za-z0-9_]*` are not generated. What `dotenv` and `@next/env` read from
the written file is not checked: they do not unescape `\"` or `\\`, and they end a bare value at
any `#`, where `readEnvFile` keeps a `#` that no whitespace precedes. No value ends in a
backslash: dotenv, and `readEnvFile` with it, takes a quote behind a backslash as escaped, so a
later line whose quote a comment follows, such as a value starting with `#`, would close it (open). Unclosed
quotes are double quotes. After one, only lines that cannot close it are generated, and no pulled
value starts with `#`: the line written for it would close that quote, so the next identical
pull appends it again (open). Which value wins when a file assigns a key twice is not checked. Whether `removed`
names a key once or once per assignment is not checked: reported keys are compared as sets.
A single-quoted value that holds its own quote has no comment after the line or after an inner
quote.
*/

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	differs,
	type Observation,
	oracleProperty,
	pass,
	type Verdict,
	violation,
} from "@tanstack/oracles";
import fc from "fast-check";
import { mergeEnvFile, readEnvFile } from "../../src/env_file.js";

// Histories

/**
 * Keys drawn from a small pool, so user lines, pulled keys and managed keys collide. Names that
 * shadow `Object.prototype` members are valid env var names too.
 */
const KEYS = [
	"DATABASE_URL",
	"DATABASE_URL_UNPOOLED",
	"NEON_AUTH_BASE_URL",
	"PGHOST",
	"FOO",
	"APP_SECRET",
	"constructor",
	"__proto__",
] as const;
const MAX_LINES = 8;
const MAX_UPDATES = 4;

const chars = (s: string) => Array.from(s);
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const NAME_HEAD = chars("abcxyzABCXYZ_");
const NAME_TAIL = chars("abcxyzABCXYZ_0189");
/** Any env var name, so the round trip is not tied to the pool. */
const anyName = fc.oneof(
	fc.constantFrom(...KEYS),
	fc
		.tuple(
			fc.constantFrom(...NAME_HEAD),
			fc.string({ unit: fc.constantFrom(...NAME_TAIL), maxLength: 12 }),
		)
		.map(
			([head, tail]) => head + tail,
			(name) => {
				if (
					typeof name !== "string" ||
					!NAME.test(name) ||
					!NAME_HEAD.includes(name[0] ?? "") ||
					name.length > 13 ||
					!chars(name.slice(1)).every((c) => NAME_TAIL.includes(c))
				)
					throw new Error(`not a generated name: ${String(name)}`);
				return [name[0] ?? "", name.slice(1)] as [string, string];
			},
		),
);

const ascii = fc.string({ unit: "grapheme-ascii", minLength: 1, maxLength: 1 });
const special = fc.constantFrom(...chars(" #\"'=\\\t$`é日😀"));
/** A value with no line break: what one dotenv line can hold. */
const lineSafeValue = fc.string({
	unit: fc.oneof(ascii, special),
	maxLength: 48,
});
/**
 * dotenv takes a quote behind a backslash as escaped, so no quoting closes a value that ends in
 * one; no generated value does.
 */
const noTrailingBackslash = (value: fc.Arbitrary<string>) =>
	value.filter((v) => !v.endsWith("\\"));
/** Any string a pull could write, line breaks and control characters included. */
const anyValue = noTrailingBackslash(
	fc.oneof(lineSafeValue, fc.string({ unit: "binary", maxLength: 48 })),
);
const BARE_CHARS = "abcdefghijklmnopqrstuvwxyzABCXYZ0123456789:/@._?=&%+-";
const bareValue = fc.string({
	unit: fc.constantFrom(...chars(BARE_CHARS)),
	maxLength: 24,
});
/**
 * A bare value a user writes, which can hold `#` (`p#ss`, `#fff`). After an unclosed quote only
 * {@link bareValue} follows, since the line written for a value starting with `#` closes it.
 */
const userBareValue = fc.string({
	unit: fc.constantFrom(...chars(`${BARE_CHARS}#`)),
	maxLength: 24,
});
/**
 * One line of a multi-line quoted value. It can hold `"` and `\`, which a double-quoted value
 * escapes. `~` stands for the value's own quote behind a backslash (`\'` or `` \` ``), which
 * dotenv does not let close a single-quoted or backtick value.
 */
const multilinePart = fc.string({
	unit: fc.constantFrom(
		...chars(
			'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_=:/ .#-"\\~',
		),
	),
	maxLength: 40,
});
const multilineValue = noTrailingBackslash(
	fc.array(multilinePart, { minLength: 2, maxLength: 3 }).map(
		(parts) => parts.join("\n"),
		(value) => {
			if (typeof value !== "string")
				throw new Error("a multi-line value is a string");
			const parts = value.split("\n");
			if (parts.length < 2 || parts.length > 3)
				throw new Error(`not 2 or 3 lines: ${value}`);
			return parts;
		},
	),
);

type Quote =
	| "none"
	| "double"
	| "single"
	| "multiline"
	| "multiline-single"
	| "multiline-backtick"
	| "unclosed";
/** The quote a multi-line value opens with and closes with. */
const MULTILINE_MARK: Partial<Record<Quote, string>> = {
	multiline: '"',
	"multiline-single": "'",
	"multiline-backtick": "`",
};
const isMultiline = (quote: Quote) => MULTILINE_MARK[quote] !== undefined;
type AssignLine = {
	kind: "assign";
	key: string;
	value: string;
	quote: Quote;
	indent: "" | "  " | "\t";
	exported: "" | "export " | "export\t";
	separator: "=" | " = " | "\t=\t" | "= ";
	/** What follows the value on its line: nothing, whitespace, or a `# comment`. */
	trailing: "" | "  " | " # note" | "\t# note" | " # note\u2028more";
};
type UserLine =
	| { kind: "comment"; text: string }
	| { kind: "commented-out"; key: string; value: string }
	| { kind: "blank"; text: "" | "  " | "\t" }
	| AssignLine;
/**
 * `tail` is an assignment whose opening double quote never closes. Only `afterTail` lines follow
 * it: bare and double-quoted assignments of bare values. A double-quoted value starting with `#`
 * would close it, as dotenv reads the rest as a comment.
 */
type EnvFile = {
	lines: UserLine[];
	tail: AssignLine | null;
	afterTail: AssignLine[];
	ending: "\n" | "\r\n";
	finalNewline: boolean;
};
type Pull = { updates: [string, string][]; managed: string[] };
type MergeHistory = { file: EnvFile; pull: Pull };
type RoundTripHistory = { updates: [string, string][] };
type ReadHistory = { file: EnvFile };

const assignLine = (
	quote: Quote,
	value: fc.Arbitrary<string>,
	trailing: fc.Arbitrary<AssignLine["trailing"]> = fc.constantFrom(
		"" as const,
		"  " as const,
		" # note" as const,
		"\t# note" as const,
		" # note\u2028more" as const,
	),
) =>
	fc.record({
		kind: fc.constant("assign" as const),
		key: fc.constantFrom(...KEYS),
		value,
		quote: fc.constant(quote),
		indent: fc.constantFrom("" as const, "  " as const, "\t" as const),
		exported: fc.constantFrom(
			"" as const,
			"export " as const,
			"export\t" as const,
		),
		separator: fc.constantFrom(
			"=" as const,
			" = " as const,
			"\t=\t" as const,
			"= " as const,
		),
		trailing,
	});
/**
 * A single-quoted value holding its own quote (`'It's #1'`), which closes it before the line ends.
 * No comment follows the line or an inner quote: the comment would end the value there.
 */
const innerQuoteLine = assignLine(
	"single",
	fc
		.string({ unit: fc.constantFrom(...chars("It's #1ab")), maxLength: 12 })
		.filter((value) => value.includes("'") && !/'\s*#/.test(value)),
	fc.constantFrom("" as const, "  " as const),
);
const userLine: fc.Arbitrary<UserLine> = fc.oneof(
	fc.record({
		kind: fc.constant("comment" as const),
		text: fc.string({ unit: "grapheme-ascii", maxLength: 24 }),
	}),
	fc.record({
		kind: fc.constant("commented-out" as const),
		key: fc.constantFrom(...KEYS),
		value: bareValue,
	}),
	fc.record({
		kind: fc.constant("blank" as const),
		text: fc.constantFrom("" as const, "  " as const, "\t" as const),
	}),
	assignLine("none", userBareValue),
	assignLine("double", anyValue),
	assignLine(
		"single",
		noTrailingBackslash(
			fc.string({
				unit: fc.constantFrom(...chars('ab Z9#"=\\$:/@.é日')),
				maxLength: 24,
			}),
		),
	),
	assignLine("multiline", multilineValue),
	assignLine("multiline-single", multilineValue),
	assignLine("multiline-backtick", multilineValue),
	innerQuoteLine,
);
const envFileOf = (
	tail: fc.Arbitrary<AssignLine | null>,
): fc.Arbitrary<EnvFile> =>
	fc.record({
		lines: fc.array(userLine, { maxLength: MAX_LINES }),
		tail,
		afterTail: fc.array(
			fc.oneof(
				assignLine("none", bareValue),
				assignLine("double", bareValue),
			),
			{ maxLength: 2 },
		),
		ending: fc.constantFrom("\n" as const, "\r\n" as const),
		finalNewline: fc.boolean(),
	});
const unclosedLine = assignLine("unclosed", bareValue);
const envFile = envFileOf(fc.option(unclosedLine, { nil: null }));
const updatesOf = (keys: fc.Arbitrary<string>, value: fc.Arbitrary<string>) =>
	fc.uniqueArray(fc.tuple(keys, value), {
		selector: (entry) => entry[0],
		maxLength: MAX_UPDATES,
	});
const pullOf = (value: fc.Arbitrary<string>): fc.Arbitrary<Pull> =>
	fc.record({
		updates: updatesOf(fc.constantFrom(...KEYS), value),
		managed: fc.subarray([...KEYS]),
	});
/**
 * After an unclosed quote, a pulled value starting with `#` would be written as `KEY="#…"`,
 * which closes that quote; those pulls are left out of files with one.
 */
const mergeHistory: fc.Arbitrary<MergeHistory> = fc.oneof(
	fc.record({ file: envFileOf(fc.constant(null)), pull: pullOf(anyValue) }),
	fc.record({
		file: envFileOf(unclosedLine),
		pull: pullOf(anyValue.filter((value) => !/^\s*#/.test(value))),
	}),
);

/** A user assignment in the plainest layout, for constructed histories. */
const assign = (
	key: string,
	value: string,
	quote: Quote = "none",
): AssignLine => ({
	kind: "assign",
	key,
	value,
	quote,
	indent: "",
	exported: "",
	separator: "=",
	trailing: "",
});

/** Every user line of a file in order: the lines, the unclosed tail, then what follows it. */
const allLines = (file: EnvFile): UserLine[] => [
	...file.lines,
	...(file.tail ? [file.tail] : []),
	...file.afterTail,
];

/** Room for the lines and keys a constructed history adds to a generated one. */
const room = <T>(items: readonly T[], max: number, added: number): T[] =>
	items.slice(0, max - added);

const LINE_BREAK = /[\n\r\u2028\u2029]/;

// Model: the documented dotenv format, written without production's helpers.

/** The documented escapes inside double quotes. */
const escapeDouble = (value: string): string =>
	value.replace(/[\\"\n\r]/g, (c) =>
		c === "\n" ? "\\n" : c === "\r" ? "\\r" : `\\${c}`,
	);

/** The physical lines a user line renders to, without line endings. */
const renderLines = (line: UserLine): string[] => {
	if (line.kind === "comment") return [`# ${line.text}`];
	if (line.kind === "commented-out") return [`# ${line.key}=${line.value}`];
	if (line.kind === "blank") return [line.text];
	const prefix = `${line.indent}${line.exported}${line.key}${line.separator}`;
	const mark = MULTILINE_MARK[line.quote];
	if (mark !== undefined) {
		const parts = line.value
			.split("\n")
			.map((part) =>
				mark === '"'
					? escapeDouble(part)
					: part.split("~").join(`\\${mark}`),
			);
		return parts.map((part, index) =>
			index === 0
				? `${prefix}${mark}${part}`
				: index === parts.length - 1
					? `${part}${mark}${line.trailing}`
					: part,
		);
	}
	if (line.quote === "unclosed")
		return [`${prefix}"${line.value}${line.trailing}`];
	const value =
		line.quote === "double"
			? `"${escapeDouble(line.value)}"`
			: line.quote === "single"
				? `'${line.value}'`
				: line.value;
	return [`${prefix}${value}${line.trailing}`];
};

const renderFile = (file: EnvFile, ending = file.ending): string => {
	const lines = allLines(file).flatMap(renderLines);
	return lines.length === 0
		? ""
		: lines.join(ending) + (file.finalNewline ? ending : "");
};

/** Each user line with its physical lines as they appear in the file, `\r` included for CRLF. */
const physicalLines = (
	file: EnvFile,
): { line: UserLine; texts: string[] }[] => {
	const total = allLines(file).flatMap(renderLines).length;
	let index = 0;
	return allLines(file).map((line) => ({
		line,
		texts: renderLines(line).map((text) => {
			index++;
			return file.ending === "\r\n" &&
				(index < total || file.finalNewline)
				? `${text}\r`
				: text;
		}),
	}));
};

/** One expected line of the merged file: a user line kept as is, or a pulled key's line. */
type Expected = { user: string } | { pulled: string };

/**
 * The merged file, line by line: user lines stay, each assignment of a pulled key becomes one
 * pulled line where it stood, pruned assignments go, blank lines at the end may go, and pulled
 * keys the file did not assign follow in the order given.
 */
const expectedLines = (plan: MergeHistory) => {
	const pulled = new Set(plan.pull.updates.map(([key]) => key));
	const pruned = new Set(plan.pull.managed.filter((key) => !pulled.has(key)));
	const kept = physicalLines(plan.file).flatMap(
		({ line, texts }): Expected[] =>
			line.kind !== "assign"
				? texts.map((text) => ({ user: text }))
				: pulled.has(line.key)
					? [{ pulled: line.key }]
					: pruned.has(line.key)
						? []
						: texts.map((text) => ({ user: text })),
	);
	let end = kept.length;
	while (end > 0) {
		const last = kept[end - 1];
		if (last === undefined || !("user" in last) || last.user.trim() !== "")
			break;
		end--;
	}
	const assigned = new Set(
		allLines(plan.file).flatMap((line) =>
			line.kind === "assign" ? [line.key] : [],
		),
	);
	return {
		body: kept.slice(0, end),
		trailingBlanks: kept.slice(end),
		appended: plan.pull.updates
			.filter(([key]) => !assigned.has(key))
			.map(([key]): Expected => ({ pulled: key })),
	};
};

type ExpectedFile = ReturnType<typeof expectedLines>;

/** Align the actual lines with the expected ones, or say why they cannot align. */
const align = (
	{ body, trailingBlanks, appended }: ExpectedFile,
	actual: string[],
): Expected[] | string => {
	const kept = actual.length - body.length - appended.length;
	if (kept < 0 || kept > trailingBlanks.length)
		return `the file has ${actual.length} lines; expected ${body.length + appended.length} plus up to ${trailingBlanks.length} trailing blank lines`;
	return [...body, ...trailingBlanks.slice(0, kept), ...appended];
};

/** Split file text into lines, without the empty string after a final newline. */
const linesOf = (content: string): string[] => {
	if (content === "") return [];
	const lines = content.split("\n");
	return lines[lines.length - 1] === "" ? lines.slice(0, -1) : lines;
};

/** The escapes a double-quoted value may hold, and the character each one stands for. */
const DOUBLE_QUOTED_ESCAPES: Record<string, string> = {
	'"': '"',
	"\\": "\\",
	n: "\n",
	r: "\r",
};

const decodeDouble = (inner: string): string => {
	let out = "";
	for (let i = 0; i < inner.length; i++) {
		const next = inner[i + 1];
		const decoded =
			inner[i] === "\\" && next !== undefined
				? DOUBLE_QUOTED_ESCAPES[next]
				: undefined;
		if (decoded !== undefined) {
			out += decoded;
			i++;
		} else {
			out += inner[i];
		}
	}
	return out;
};

/** The check's reading of one written assignment line, or null for any other line. */
const decodeAssignment = (
	line: string,
): { key: string; value: string } | null => {
	const match =
		/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=([\s\S]*)$/.exec(line);
	if (!match?.[1] || match[2] === undefined) return null;
	const raw = match[2].trim();
	if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"'))
		return { key: match[1], value: decodeDouble(raw.slice(1, -1)) };
	if (raw.length >= 2 && raw.startsWith("'") && raw.endsWith("'"))
		return { key: match[1], value: raw.slice(1, -1) };
	return { key: match[1], value: raw };
};

const byKey = (
	[a]: readonly [string, unknown],
	[b]: readonly [string, unknown],
): number => (a < b ? -1 : a > b ? 1 : 0);
const sortedEntries = (map: Record<string, string>): [string, string][] =>
	Object.entries(map).sort(byKey);

/**
 * The value `readEnvFile` owes for an assignment: the quotes it opens and closes are stripped,
 * double-quote escapes are decoded, and single-quoted and backtick values are taken literally.
 * A comment after the closing quote is not part of the value. No generated bare value holds
 * whitespace or a quote, and every `trailing` comment starts after whitespace, so a bare value is
 * its own text unless it opens with `#` after whitespace, which makes all of it a comment. A
 * value whose quote never closes keeps that quote.
 */
const readValue = (line: AssignLine): string => {
	if (line.quote === "none")
		return line.value.startsWith("#") && !line.separator.endsWith("=")
			? ""
			: line.value;
	if (line.quote === "unclosed") return `"${line.value}`;
	if (line.quote === "multiline-single")
		return line.value.split("~").join("\\'");
	if (line.quote === "multiline-backtick")
		return line.value.split("~").join("\\`");
	return line.value;
};

// Driver

const errorOf = (observations: ReadonlyArray<Observation>) =>
	observations.find((o) => o.checkpoint === "error");
const valueAt = <T>(
	observations: ReadonlyArray<Observation>,
	checkpoint: string,
): T => {
	const found = observations.find((o) => o.checkpoint === checkpoint);
	if (!found) throw new Error(`no observation at ${checkpoint}`);
	return found.value as T;
};

/** Run `body` in a fresh directory, recording a production throw as an observation. */
const inTempDir = (
	observe: (checkpoint: string, value: unknown) => void,
	body: (dir: string) => void,
): void => {
	const dir = mkdtempSync(join(tmpdir(), "env-oracle-"));
	try {
		body(dir);
	} catch (error) {
		observe(
			"error",
			error instanceof Error ? error.message : String(error),
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
};

type Reported = { written: string[]; removed: string[] };

const runPull = (
	path: string,
	pull: Pull,
): { content: string; reported: Reported } => {
	const { written, removed } = mergeEnvFile(
		path,
		Object.fromEntries(pull.updates),
		{ managedKeys: pull.managed },
	);
	return {
		content: readFileSync(path, "utf8"),
		reported: { written, removed },
	};
};

/** Records the first pull's file and reported keys, then the file after the same pull again. */
const mergeDriver = (
	plan: MergeHistory,
	observe: (checkpoint: string, value: unknown) => void,
) =>
	inTempDir(observe, (dir) => {
		const path = join(dir, ".env.local");
		writeFileSync(path, renderFile(plan.file));
		const first = runPull(path, plan.pull);
		observe("content", first.content);
		observe("reported", first.reported);
		observe("content again", runPull(path, plan.pull).content);
	});

const errorVerdict = (
	observations: ReadonlyArray<Observation>,
	law: string,
): Verdict | undefined => {
	const error = errorOf(observations);
	return error
		? violation("error", `production threw: ${String(error.value)}`, law)
		: undefined;
};

const hasAssign = (file: EnvFile, key: string) =>
	allLines(file).some((line) => line.kind === "assign" && line.key === key);
const assignCount = (file: EnvFile, key: string) =>
	allLines(file).filter((line) => line.kind === "assign" && line.key === key)
		.length;
const singlyAssigned = (file: EnvFile): AssignLine[] =>
	allLines(file).flatMap((line) =>
		line.kind === "assign" && assignCount(file, line.key) === 1
			? [line]
			: [],
	);
const pulledKeys = (plan: MergeHistory) =>
	plan.pull.updates.map(([key]) => key);

// Round trip

const ROUND_TRIP = "round trip";
oracleProperty({
	id: "env-file-round-trip",
	law: {
		statement:
			"For every env var name and every string without lone surrogates, readEnvFile returns the value mergeEnvFile wrote, and the file holds no carriage return.",
		authority:
			"readEnvFile JSDoc in src/env_file.ts (it reads 'the quoting mergeEnvFile writes'); formatLine JSDoc (every value stays on one line).",
		limits: "Writes into a new file only; files with existing lines are the other laws' domain. Lone surrogates cannot be written as UTF-8. Names follow [A-Za-z_][A-Za-z0-9_]*.",
	},
	owns: ["src/env_file.ts#mergeEnvFile", "src/env_file.ts#readEnvFile"],
	work: { ratio: 1.11 },
	histories: {
		arbitrary: fc.record({ updates: updatesOf(anyName, anyValue) }),
		runs: 100,
		fixedSeeds: [1],
		states: [
			"value needs quotes",
			"line break in value",
			"line separator in value",
			"prototype-named key",
			"value starts with a quote",
		],
		constructed: [
			{
				name: "value needs quotes",
				enters: ["value needs quotes"],
				build: (generated): RoundTripHistory => ({
					updates: [
						["DATABASE_URL", "a b"],
						...room(
							generated.updates.filter(
								([key, value]) =>
									key !== "DATABASE_URL" &&
									key !== "__proto__" &&
									!LINE_BREAK.test(value),
							),
							MAX_UPDATES,
							1,
						),
					],
				}),
			},
			{
				name: "line break in value",
				enters: ["line break in value", "value needs quotes"],
				build: (generated): RoundTripHistory => ({
					updates: [
						[
							"APP_SECRET",
							"-----BEGIN KEY-----\r\nabc\n-----END KEY-----",
						],
						...room(
							generated.updates.filter(
								([key]) => key !== "APP_SECRET",
							),
							MAX_UPDATES,
							1,
						),
					],
				}),
			},
			{
				name: "line separator in value",
				enters: [
					"line separator in value",
					"line break in value",
					"value needs quotes",
				],
				build: (generated): RoundTripHistory => ({
					updates: [
						["APP_SECRET", "a\u2028b\u2029c"],
						...room(
							generated.updates.filter(
								([key]) => key !== "APP_SECRET",
							),
							MAX_UPDATES,
							1,
						),
					],
				}),
			},
			{
				name: "value starts with a quote",
				enters: ["value starts with a quote", "value needs quotes"],
				build: (generated): RoundTripHistory => ({
					updates: [
						["APP_SECRET", "`abc"],
						["FOO", "'x"],
						["PGHOST", '"y'],
						["DATABASE_URL", "`"],
					],
				}),
			},
			{
				name: "prototype-named key",
				enters: ["prototype-named key"],
				build: (generated): RoundTripHistory => ({
					updates: [
						["__proto__", "x"],
						...room(
							generated.updates.filter(
								([key]) => key !== "__proto__",
							),
							MAX_UPDATES,
							1,
						),
					],
				}),
			},
		],
	},
	reached: (plan) => [
		...(plan.updates.some(([, v]) => /[\s#"'=]/.test(v))
			? ["value needs quotes"]
			: []),
		...(plan.updates.some(([, v]) => LINE_BREAK.test(v))
			? ["line break in value"]
			: []),
		...(plan.updates.some(([, v]) => /[\u2028\u2029]/.test(v))
			? ["line separator in value"]
			: []),
		...(plan.updates.some(([k]) => k === "__proto__")
			? ["prototype-named key"]
			: []),
		...(plan.updates.some(([, v]) => /^["'`]/.test(v))
			? ["value starts with a quote"]
			: []),
	],
	model: (plan) => [...plan.updates].sort(byKey),
	driver: (plan, observe) =>
		inTempDir(observe, (dir) => {
			const path = join(dir, ".env.local");
			mergeEnvFile(path, Object.fromEntries(plan.updates));
			// dotenv reads a lone `\r` as a line break, so a raw one splits the value for it.
			observe(
				"carriage return",
				readFileSync(path, "utf8").includes("\r"),
			);
			const read = readEnvFile(path);
			observe(
				"read",
				plan.updates
					.map(([key]): [string, string | null] => [
						key,
						Object.prototype.hasOwnProperty.call(read, key)
							? (read[key] ?? null)
							: null,
					])
					.sort(byKey),
			);
		}),
	check: (_plan, observations, expected) =>
		errorVerdict(observations, ROUND_TRIP) ??
		differs(
			"carriage return",
			ROUND_TRIP,
			valueAt(observations, "carriage return"),
			false,
			"mergeEnvFile wrote a raw carriage return instead of `\\r`",
		) ??
		differs(
			"read",
			ROUND_TRIP,
			valueAt(observations, "read"),
			expected,
			"readEnvFile returned a different value than mergeEnvFile wrote (null: key missing)",
		) ??
		pass,
	calibrations: [
		{
			name: "a value read back with one character dropped",
			law: ROUND_TRIP,
			history: { constructed: "value needs quotes" },
			corrupt: (trace) =>
				trace.map((o) =>
					o.checkpoint === "read"
						? {
								...o,
								value: (o.value as [string, string][]).map(
									([key, value]): [string, string] =>
										key === "DATABASE_URL"
											? [key, value.slice(1)]
											: [key, value],
								),
							}
						: o,
				),
		},
	],
});

// Pulled values win

const PULLED_WIN = "pulled values win";
oracleProperty({
	id: "env-file-pulled-values-win",
	law: {
		statement:
			"For every file, pull and set of managed keys, each assignment of a pulled key is replaced in place by one line carrying the pulled value, pulled keys the file does not assign are appended in the order given, and no assignment remains for a managed key that was not pulled.",
		authority:
			"mergeEnvFile JSDoc in src/env_file.ts ('Keys present in both are updated in place; keys only in `updates` are appended'); the env pull comment in src/commands/env.ts ('prune any Neon-owned vars the branch no longer has').",
		limits: "Pulled lines are compared by decoded key and value, so the quoting is free.",
	},
	owns: ["src/env_file.ts#mergeEnvFile"],
	work: { ratio: 1.02 },
	histories: {
		arbitrary: mergeHistory,
		runs: 100,
		fixedSeeds: [1],
		states: [
			"managed key pruned",
			"pulled key twice on disk",
			"keys appended",
			"pulled multi-line assignment",
			"prototype-named managed key pruned",
			"pulled key after an unclosed quote",
		],
		measured: ["pulled key already on disk"],
		constructed: [
			{
				name: "managed key pruned",
				enters: ["managed key pruned"],
				build: (generated): MergeHistory => ({
					file: {
						...generated.file,
						lines: [
							...room(
								generated.file.lines.filter(
									(line) =>
										line.kind !== "assign" ||
										line.key !== "NEON_AUTH_BASE_URL",
								),
								MAX_LINES,
								1,
							),
							assign("NEON_AUTH_BASE_URL", "https://old.example"),
						],
					},
					pull: {
						updates: generated.pull.updates.filter(
							([key]) => key !== "NEON_AUTH_BASE_URL",
						),
						managed: ["NEON_AUTH_BASE_URL"],
					},
				}),
			},
			{
				name: "pulled key twice on disk",
				enters: ["pulled key twice on disk"],
				build: (generated): MergeHistory => ({
					file: {
						...generated.file,
						lines: [
							assign("DATABASE_URL", "old1"),
							...room(generated.file.lines, MAX_LINES, 2),
							assign("DATABASE_URL", "old2"),
						],
					},
					pull: {
						updates: [
							["DATABASE_URL", "new"],
							...room(
								generated.pull.updates.filter(
									([key]) => key !== "DATABASE_URL",
								),
								MAX_UPDATES,
								1,
							),
						],
						managed: generated.pull.managed,
					},
				}),
			},
			{
				name: "keys appended",
				enters: ["keys appended"],
				build: (generated): MergeHistory => ({
					file: {
						...generated.file,
						tail: null,
						afterTail: [],
						lines: generated.file.lines.filter(
							(line) =>
								line.kind !== "assign" ||
								(line.key !== "PGHOST" && line.key !== "FOO"),
						),
					},
					pull: {
						updates: [
							["PGHOST", "h"],
							["FOO", "b"],
						],
						managed: generated.pull.managed,
					},
				}),
			},
			{
				name: "pulled multi-line assignment",
				enters: ["pulled multi-line assignment"],
				build: (generated): MergeHistory => ({
					file: {
						...generated.file,
						lines: [
							...room(
								generated.file.lines.filter(
									(line) =>
										line.kind !== "assign" ||
										line.key !== "APP_SECRET",
								),
								MAX_LINES,
								1,
							),
							assign("APP_SECRET", "line1\nline2=x", "multiline"),
						],
					},
					pull: {
						updates: [["APP_SECRET", "new"]],
						managed: generated.pull.managed,
					},
				}),
			},
			{
				name: "pulled key after an unclosed quote",
				enters: ["pulled key after an unclosed quote"],
				build: (generated): MergeHistory => ({
					file: {
						...generated.file,
						tail: assign("APP_SECRET", "abc", "unclosed"),
						afterTail: [assign("DATABASE_URL", "old", "double")],
					},
					pull: {
						updates: [["DATABASE_URL", "new value"]],
						managed: generated.pull.managed.filter(
							(key) => key !== "APP_SECRET",
						),
					},
				}),
			},
			{
				name: "prototype-named managed key pruned",
				enters: [
					"prototype-named managed key pruned",
					"managed key pruned",
				],
				build: (generated): MergeHistory => ({
					file: {
						...generated.file,
						lines: [
							...room(generated.file.lines, MAX_LINES, 1),
							assign("constructor", "stale"),
						],
					},
					pull: {
						updates: generated.pull.updates.filter(
							([key]) => key !== "constructor",
						),
						managed: ["constructor"],
					},
				}),
			},
		],
	},
	reached: (plan) => {
		const pulled = pulledKeys(plan);
		const prunedOnDisk = plan.pull.managed.filter(
			(k) => !pulled.includes(k) && hasAssign(plan.file, k),
		);
		return [
			...(prunedOnDisk.length > 0 ? ["managed key pruned"] : []),
			...(pulled.some((k) => assignCount(plan.file, k) >= 2)
				? ["pulled key twice on disk"]
				: []),
			...(pulled.filter((k) => !hasAssign(plan.file, k)).length >= 2
				? ["keys appended"]
				: []),
			...(plan.file.lines.some(
				(line) =>
					line.kind === "assign" &&
					isMultiline(line.quote) &&
					pulled.includes(line.key),
			)
				? ["pulled multi-line assignment"]
				: []),
			...(prunedOnDisk.some(
				(k) => k === "constructor" || k === "__proto__",
			)
				? ["prototype-named managed key pruned"]
				: []),
			...(plan.file.tail &&
			plan.file.afterTail.some((line) => pulled.includes(line.key))
				? ["pulled key after an unclosed quote"]
				: []),
			...(pulled.some((k) => hasAssign(plan.file, k))
				? ["pulled key already on disk"]
				: []),
		];
	},
	model: (plan) => ({ file: expectedLines(plan), values: plan.pull.updates }),
	driver: mergeDriver,
	check: (_plan, observations, expected) => {
		const error = errorVerdict(observations, PULLED_WIN);
		if (error) return error;
		const actual = linesOf(valueAt<string>(observations, "content"));
		const aligned = align(expected.file, actual);
		if (typeof aligned === "string")
			return violation("content", aligned, PULLED_WIN);
		const values = new Map(expected.values);
		for (const [index, expected] of aligned.entries()) {
			if (!("pulled" in expected)) continue;
			const line = actual[index] ?? "";
			const assignment = decodeAssignment(line);
			if (
				assignment?.key !== expected.pulled ||
				assignment.value !== values.get(expected.pulled)
			)
				return violation(
					"content",
					`line ${index + 1} should assign the pulled ${expected.pulled}, but is ${JSON.stringify(line)}`,
					PULLED_WIN,
					{
						actual: assignment,
						expected: values.get(expected.pulled),
					},
				);
		}
		return pass;
	},
	calibrations: [
		{
			name: "a pruned managed key left in the file",
			law: PULLED_WIN,
			history: { constructed: "managed key pruned" },
			corrupt: (trace) =>
				trace.map((o) =>
					o.checkpoint === "content"
						? {
								...o,
								value: `${String(o.value)}NEON_AUTH_BASE_URL=https://old.example\n`,
							}
						: o,
				),
		},
		{
			name: "appended keys in reverse order",
			law: PULLED_WIN,
			history: { constructed: "keys appended" },
			corrupt: (trace) =>
				trace.map((o) => {
					if (o.checkpoint !== "content") return o;
					const lines = String(o.value).split("\n");
					const pghost = lines
						.map((l) => l.startsWith("PGHOST="))
						.lastIndexOf(true);
					const foo = lines
						.map((l) => l.startsWith("FOO="))
						.lastIndexOf(true);
					[lines[pghost], lines[foo]] = [
						lines[foo] ?? "",
						lines[pghost] ?? "",
					];
					return { ...o, value: lines.join("\n") };
				}),
		},
	],
});

// User lines untouched

const USER_LINES = "user lines untouched";
oracleProperty({
	id: "env-file-user-lines-untouched",
	law: {
		statement:
			"For every file and pull, each line outside an assignment of a pulled or managed key survives byte for byte and in order; only blank lines at the end of the file may go.",
		authority:
			"MergeEnvOptions JSDoc in src/env_file.ts ('a user's own lines are never touched'); mergeEnvFile JSDoc (preserving 'comments, blank lines, unrelated keys' and 'the file's existing order').",
		limits: "Unclosed quotes are double quotes, followed only by lines that cannot close them. No value ends in a backslash.",
	},
	owns: ["src/env_file.ts#mergeEnvFile"],
	histories: {
		arbitrary: mergeHistory,
		runs: 100,
		fixedSeeds: [1],
		states: [
			"user lines around pulled lines",
			"crlf file",
			"multi-line value holds a pulled key's line",
			"blank line before a pulled line",
		],
		constructed: [
			{
				name: "user lines around pulled lines",
				enters: ["user lines around pulled lines"],
				build: (generated): MergeHistory => ({
					file: {
						ending: "\n",
						finalNewline: true,
						tail: null,
						afterTail: [],
						lines: [
							{ kind: "comment", text: "mine" },
							{ ...assign("FOO", "bar"), separator: " = " },
							assign("DATABASE_URL", "old"),
							{ kind: "blank", text: "" },
							{
								...assign("APP_SECRET", "a b", "single"),
								exported: "export ",
							},
						],
					},
					pull: {
						updates: [
							["DATABASE_URL", "new"],
							...room(
								generated.pull.updates.filter(
									([key]) =>
										key !== "DATABASE_URL" &&
										key !== "FOO" &&
										key !== "APP_SECRET",
								),
								MAX_UPDATES,
								1,
							),
						],
						managed: generated.pull.managed.filter(
							(key) => key !== "FOO" && key !== "APP_SECRET",
						),
					},
				}),
			},
			{
				name: "crlf file",
				enters: ["crlf file"],
				build: (generated): MergeHistory => ({
					file: {
						...generated.file,
						ending: "\r\n",
						lines: [
							{ kind: "comment", text: "windows" },
							...room(generated.file.lines, MAX_LINES, 1),
						],
					},
					pull: generated.pull,
				}),
			},
			{
				name: "multi-line value holds a pulled key's line",
				enters: [
					"multi-line value holds a pulled key's line",
					"user lines around pulled lines",
				],
				build: (generated): MergeHistory => ({
					file: {
						...generated.file,
						lines: [
							assign("DATABASE_URL", "postgres://old"),
							assign(
								"APP_SECRET",
								"Set this in prod:\nDATABASE_URL=postgres://example",
								"multiline",
							),
							...room(
								generated.file.lines.filter(
									(line) =>
										line.kind !== "assign" ||
										(line.key !== "APP_SECRET" &&
											line.key !== "DATABASE_URL"),
								),
								MAX_LINES,
								2,
							),
						],
					},
					pull: {
						updates: [["DATABASE_URL", "postgres://new"]],
						managed: generated.pull.managed.filter(
							(key) => key !== "APP_SECRET",
						),
					},
				}),
			},
			{
				name: "single-quoted multi-line value holds a pulled key's line",
				enters: [
					"multi-line value holds a pulled key's line",
					"user lines around pulled lines",
				],
				build: (generated): MergeHistory => ({
					file: {
						...generated.file,
						lines: [
							assign("DATABASE_URL", "postgres://old"),
							assign(
								"APP_SECRET",
								"see:\nDATABASE_URL=example",
								"multiline-single",
							),
							...room(
								generated.file.lines.filter(
									(line) =>
										line.kind !== "assign" ||
										(line.key !== "APP_SECRET" &&
											line.key !== "DATABASE_URL"),
								),
								MAX_LINES,
								2,
							),
						],
					},
					pull: {
						updates: [["DATABASE_URL", "postgres://new"]],
						managed: generated.pull.managed.filter(
							(key) => key !== "APP_SECRET",
						),
					},
				}),
			},
			{
				name: "escaped quote inside a single-quoted multi-line value",
				enters: [
					"multi-line value holds a pulled key's line",
					"user lines around pulled lines",
				],
				build: (generated): MergeHistory => ({
					file: {
						...generated.file,
						lines: [
							assign("DATABASE_URL", "placeholder"),
							assign(
								"APP_SECRET",
								"a\nY=~c\nDATABASE_URL=placeholder",
								"multiline-single",
							),
							...room(
								generated.file.lines.filter(
									(line) =>
										line.kind !== "assign" ||
										(line.key !== "APP_SECRET" &&
											line.key !== "DATABASE_URL"),
								),
								MAX_LINES,
								2,
							),
						],
					},
					pull: {
						updates: [["DATABASE_URL", "postgres://real"]],
						managed: generated.pull.managed.filter(
							(key) => key !== "APP_SECRET",
						),
					},
				}),
			},
			{
				name: "comment after a CRLF multi-line value",
				enters: [
					"multi-line value holds a pulled key's line",
					"user lines around pulled lines",
					"crlf file",
				],
				build: (generated): MergeHistory => ({
					file: {
						...generated.file,
						ending: "\r\n",
						lines: [
							assign("DATABASE_URL", "postgres://old"),
							{
								...assign(
									"APP_SECRET",
									"x\nDATABASE_URL=inner\nend",
									"multiline",
								),
								trailing: " # note",
							},
							...room(
								generated.file.lines.filter(
									(line) =>
										line.kind !== "assign" ||
										(line.key !== "APP_SECRET" &&
											line.key !== "DATABASE_URL"),
								),
								MAX_LINES,
								2,
							),
						],
					},
					pull: {
						updates: [["DATABASE_URL", "postgres://new"]],
						managed: generated.pull.managed.filter(
							(key) => key !== "APP_SECRET",
						),
					},
				}),
			},
			{
				name: "blank line before a pulled line",
				enters: [
					"blank line before a pulled line",
					"user lines around pulled lines",
				],
				build: (generated): MergeHistory => ({
					file: {
						ending: "\n",
						finalNewline: true,
						tail: null,
						afterTail: [],
						lines: [
							{ kind: "comment", text: "mine" },
							{ kind: "blank", text: "" },
							assign("DATABASE_URL", "old"),
						],
					},
					pull: {
						updates: [["DATABASE_URL", "new"]],
						managed: generated.pull.managed,
					},
				}),
			},
		],
	},
	reached: (plan) => {
		const touched = new Set([...pulledKeys(plan), ...plan.pull.managed]);
		const pulled = new Set(pulledKeys(plan));
		const lines = allLines(plan.file);
		return [
			...(lines.some((l) => l.kind !== "assign" || !touched.has(l.key)) &&
			lines.some((l) => l.kind === "assign" && touched.has(l.key))
				? ["user lines around pulled lines"]
				: []),
			...(plan.file.ending === "\r\n" && lines.length > 0
				? ["crlf file"]
				: []),
			...(lines.some(
				(l) =>
					l.kind === "assign" &&
					isMultiline(l.quote) &&
					!touched.has(l.key) &&
					l.value
						.split("\n")
						.slice(1)
						.some((part) =>
							[...pulled].some((k) => part.startsWith(`${k}=`)),
						),
			)
				? ["multi-line value holds a pulled key's line"]
				: []),
			...(lines.some(
				(l, i) =>
					l.kind === "blank" &&
					lines
						.slice(i + 1)
						.every(
							(next) =>
								next.kind === "blank" ||
								(next.kind === "assign" &&
									pulled.has(next.key)),
						) &&
					lines
						.slice(i + 1)
						.some(
							(next) =>
								next.kind === "assign" && pulled.has(next.key),
						),
			)
				? ["blank line before a pulled line"]
				: []),
		];
	},
	model: expectedLines,
	driver: mergeDriver,
	check: (_plan, observations, expected) => {
		const error = errorVerdict(observations, USER_LINES);
		if (error) return error;
		const actual = linesOf(valueAt<string>(observations, "content"));
		const aligned = align(expected, actual);
		if (typeof aligned === "string")
			return violation("content", aligned, USER_LINES);
		for (const [index, expected] of aligned.entries()) {
			if ("user" in expected && actual[index] !== expected.user)
				return violation(
					"content",
					`line ${index + 1} should be the user's ${JSON.stringify(expected.user)}`,
					USER_LINES,
					{ actual: actual[index], expected: expected.user },
				);
		}
		return pass;
	},
	calibrations: [
		{
			name: "the user's comment changed",
			law: USER_LINES,
			history: { constructed: "user lines around pulled lines" },
			corrupt: (trace) =>
				trace.map((o) =>
					o.checkpoint === "content"
						? {
								...o,
								value: String(o.value)
									.split("\n")
									.map((line) =>
										line === "# mine" ? "# mine!" : line,
									)
									.join("\n"),
							}
						: o,
				),
		},
	],
});

// Either line ending

const LINE_ENDINGS = "either line ending";
oracleProperty({
	id: "env-file-either-line-ending",
	law: {
		statement:
			"For every file, readEnvFile returns exactly the keys the file assigns, each key assigned once with its value without a `#` comment that follows it, and the same map whether the lines end in LF or CRLF.",
		authority:
			"readEnvFile JSDoc in src/env_file.ts ('Comments, blank lines, and non-assignment lines are ignored'); neon dev supports Windows (src/commands/dev.ts). Decision by Andre Landgraf (GitHub andrelandgraf), 2026-12-18: a `#` comment after a value is not part of it, as dotenv and `node --env-file` read it (#1441); a `#` that no whitespace precedes stays in a bare value.",
		limits: "Which value wins for a key assigned twice is not checked. A missing file is the one unreadable path tried; a directory or a file without read permission is not.",
	},
	owns: ["src/env_file.ts#readEnvFile"],
	histories: {
		arbitrary: fc.record({ file: envFile }),
		runs: 100,
		fixedSeeds: [1],
		states: [
			"no assignment",
			"assignment",
			"commented-out assignment",
			"multi-line value",
			"unclosed quote",
			"comment after a value",
			"# inside a bare value",
			"quote inside a quoted value",
		],
		constructed: [
			{
				// The file from #1441: each value is followed by a comment.
				name: "comment after a value",
				enters: [
					"comment after a value",
					"# inside a bare value",
					"assignment",
				],
				build: (generated): ReadHistory => ({
					file: {
						...generated.file,
						tail: null,
						afterTail: [],
						lines: [
							...room(
								generated.file.lines.filter(
									(l) =>
										l.kind !== "assign" ||
										![
											"APP_SECRET",
											"PGHOST",
											"FOO",
										].includes(l.key),
								),
								MAX_LINES,
								3,
							),
							{
								...assign(
									"APP_SECRET",
									"sk_test_abc123",
									"double",
								),
								trailing: " # note",
							},
							{
								...assign("PGHOST", "587"),
								trailing: "\t# note",
							},
							{ ...assign("FOO", "p#ss"), trailing: " # note" },
						],
					},
				}),
			},
			{
				// A quote inside a single-quoted value closes it before the line ends.
				name: "quote inside a quoted value",
				enters: ["quote inside a quoted value", "assignment"],
				build: (generated): ReadHistory => ({
					file: {
						...generated.file,
						tail: null,
						afterTail: [],
						lines: [
							...room(
								generated.file.lines.filter(
									(l) =>
										l.kind !== "assign" ||
										l.key !== "NEON_AUTH_BASE_URL",
								),
								MAX_LINES,
								1,
							),
							assign("NEON_AUTH_BASE_URL", "It's #1", "single"),
						],
					},
				}),
			},
			{
				name: "no assignment",
				enters: ["no assignment"],
				build: (generated): ReadHistory => ({
					file: {
						...generated.file,
						tail: null,
						afterTail: [],
						lines: [
							{ kind: "comment", text: "only comments" },
							...room(
								generated.file.lines.filter(
									(l) => l.kind !== "assign",
								),
								MAX_LINES,
								1,
							),
						],
					},
				}),
			},
			{
				name: "assignment",
				enters: ["assignment"],
				build: (generated): ReadHistory => ({
					file: {
						...generated.file,
						lines: [
							...room(
								generated.file.lines.filter(
									(l) =>
										l.kind !== "assign" || l.key !== "FOO",
								),
								MAX_LINES,
								1,
							),
							assign("FOO", "bar"),
						],
					},
				}),
			},
			{
				name: "commented-out assignment",
				enters: ["commented-out assignment", "no assignment"],
				build: (generated): ReadHistory => ({
					file: {
						...generated.file,
						tail: null,
						afterTail: [],
						lines: [
							{
								kind: "commented-out",
								key: "DATABASE_URL",
								value: "postgres://prod",
							},
							...room(
								generated.file.lines.filter(
									(l) => l.kind !== "assign",
								),
								MAX_LINES,
								1,
							),
						],
					},
				}),
			},
			{
				name: "unclosed quote",
				enters: ["unclosed quote", "assignment"],
				build: (generated): ReadHistory => ({
					file: {
						...generated.file,
						tail: assign("PGHOST", "abc", "unclosed"),
						afterTail: [
							assign(
								"DATABASE_URL",
								"postgresql://h/db?ssl=1",
								"double",
							),
							assign("FOO", "1"),
						],
					},
				}),
			},
			{
				name: "multi-line value",
				enters: ["multi-line value", "assignment"],
				build: (generated): ReadHistory => ({
					file: {
						...generated.file,
						ending: "\r\n",
						lines: [
							...room(
								generated.file.lines.filter(
									(l) =>
										l.kind !== "assign" ||
										l.key !== "APP_SECRET",
								),
								MAX_LINES,
								1,
							),
							assign(
								"APP_SECRET",
								"-----BEGIN-----\nFOO=inside",
								"multiline",
							),
						],
					},
				}),
			},
		],
	},
	reached: (plan) => [
		allLines(plan.file).some((l) => l.kind === "assign")
			? "assignment"
			: "no assignment",
		...(plan.file.lines.some((l) => l.kind === "commented-out")
			? ["commented-out assignment"]
			: []),
		...(plan.file.lines.some(
			(l) => l.kind === "assign" && isMultiline(l.quote),
		)
			? ["multi-line value"]
			: []),
		...(plan.file.tail ? ["unclosed quote"] : []),
		...(singlyAssigned(plan.file).some((l) => l.trailing.includes("#"))
			? ["comment after a value"]
			: []),
		...(singlyAssigned(plan.file).some(
			(l) => l.quote === "none" && l.value.includes("#"),
		)
			? ["# inside a bare value"]
			: []),
		...(singlyAssigned(plan.file).some(
			(l) => l.quote === "single" && l.value.includes("'"),
		)
			? ["quote inside a quoted value"]
			: []),
	],
	model: (plan) => {
		const keys = [
			...new Set(
				allLines(plan.file).flatMap((line) =>
					line.kind === "assign" ? [line.key] : [],
				),
			),
		].sort();
		return {
			keys,
			values: allLines(plan.file)
				.flatMap((line): [string, string][] =>
					line.kind === "assign" &&
					assignCount(plan.file, line.key) === 1
						? [[line.key, readValue(line)]]
						: [],
				)
				.sort(byKey),
		};
	},
	driver: (plan, observe) =>
		inTempDir(observe, (dir) => {
			const lf = join(dir, "lf.env");
			const crlf = join(dir, "crlf.env");
			writeFileSync(lf, renderFile(plan.file, "\n"));
			writeFileSync(crlf, renderFile(plan.file, "\r\n"));
			observe("lf", sortedEntries(readEnvFile(lf)));
			observe("crlf", sortedEntries(readEnvFile(crlf)));
			const missing = join(dir, "missing.env");
			try {
				readEnvFile(missing);
				observe("missing file", null);
			} catch (error) {
				// The directory differs per run; the check owes the path relative to it.
				observe(
					"missing file",
					(error instanceof Error ? error.message : String(error))
						.split(dir)
						.join("<dir>"),
				);
			}
		}),
	check: (_plan, observations, expected) => {
		const error = errorVerdict(observations, LINE_ENDINGS);
		if (error) return error;
		const lf = valueAt<[string, string][]>(observations, "lf");
		const crlf = valueAt<[string, string][]>(observations, "crlf");
		return (
			differs(
				"missing file",
				LINE_ENDINGS,
				valueAt<string | null>(observations, "missing file"),
				`Env file not found: ${join("<dir>", "missing.env")}`,
				"reading a path with no file did not fail with its path (null: returned)",
			) ??
			differs(
				"lf",
				LINE_ENDINGS,
				lf.map(([key]) => key),
				expected.keys,
				"readEnvFile returned other keys than the file assigns",
			) ??
			differs(
				"lf",
				LINE_ENDINGS,
				expected.values.map(([key]): [string, string | null] => [
					key,
					lf.find(([k]) => k === key)?.[1] ?? null,
				]),
				expected.values,
				"a singly assigned key read back wrong (null: missing)",
			) ??
			differs(
				"crlf",
				LINE_ENDINGS,
				crlf,
				lf,
				"the CRLF file reads differently from the LF file",
			) ??
			pass
		);
	},
	calibrations: [
		{
			name: "a comment read as part of the value",
			law: LINE_ENDINGS,
			history: { constructed: "comment after a value" },
			corrupt: (trace) =>
				trace.map((o) =>
					o.checkpoint === "lf"
						? {
								...o,
								value: (o.value as [string, string][]).map(
									([key, value]): [string, string] =>
										key === "PGHOST"
											? [key, `${value}\t# note`]
											: [key, value],
								),
							}
						: o,
				),
		},
		{
			name: "a CRLF read that invents a key",
			law: LINE_ENDINGS,
			history: { constructed: "no assignment" },
			corrupt: (trace) =>
				trace.map((o) =>
					o.checkpoint === "crlf"
						? {
								...o,
								value: [
									...(o.value as [string, string][]),
									["X", "y"],
								],
							}
						: o,
				),
		},
		{
			name: "a commented-out assignment read as live",
			law: LINE_ENDINGS,
			history: { constructed: "commented-out assignment" },
			corrupt: (trace) =>
				trace.map((o) =>
					o.checkpoint === "lf"
						? {
								...o,
								value: [["DATABASE_URL", "postgres://prod"]],
							}
						: o,
				),
		},
	],
});

// Same pull twice

const SAME_PULL = "same pull twice";
oracleProperty({
	id: "env-file-same-pull-twice",
	law: {
		statement:
			"For every file and pull, merging the same pull twice gives the same file as merging it once.",
		authority:
			"src/commands/env.test.ts ('The values a pull writes have to survive the next pull'); a setter is idempotent when set to the same value.",
		limits: "Lone surrogates cannot be written as UTF-8.",
	},
	owns: ["src/env_file.ts#mergeEnvFile"],
	histories: {
		arbitrary: mergeHistory,
		runs: 100,
		fixedSeeds: [1],
		states: ["line-safe pull", "line break in pulled value"],
		constructed: [
			{
				name: "line-safe pull",
				enters: ["line-safe pull"],
				build: (generated): MergeHistory => ({
					file: generated.file,
					pull: {
						updates: [
							["DATABASE_URL", "a b"],
							...room(
								generated.pull.updates.filter(
									([key, value]) =>
										key !== "DATABASE_URL" &&
										!LINE_BREAK.test(value),
								),
								MAX_UPDATES,
								1,
							),
						],
						managed: generated.pull.managed,
					},
				}),
			},
			{
				name: "line break in pulled value",
				enters: ["line break in pulled value"],
				build: (generated): MergeHistory => ({
					file: generated.file,
					pull: {
						updates: [
							["APP_SECRET", "line1\nline2"],
							...room(
								generated.pull.updates.filter(
									([key]) => key !== "APP_SECRET",
								),
								MAX_UPDATES,
								1,
							),
						],
						managed: generated.pull.managed,
					},
				}),
			},
		],
	},
	reached: (plan) => [
		plan.pull.updates.some(([, v]) => LINE_BREAK.test(v))
			? "line break in pulled value"
			: "line-safe pull",
	],
	model: () => null,
	driver: mergeDriver,
	check: (_plan, observations) =>
		errorVerdict(observations, SAME_PULL) ??
		differs(
			"content again",
			SAME_PULL,
			valueAt(observations, "content again"),
			valueAt(observations, "content"),
			"the second identical pull changed the file",
		) ??
		pass,
	calibrations: [
		{
			name: "a second pull that adds a line",
			law: SAME_PULL,
			history: { constructed: "line-safe pull" },
			corrupt: (trace) =>
				trace.map((o) =>
					o.checkpoint === "content again"
						? { ...o, value: `${String(o.value)}orphan"\n` }
						: o,
				),
		},
	],
});

// Reported keys

const REPORTED = "reported keys";
const sortedSet = (keys: readonly string[]): string[] =>
	[...new Set(keys)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
/** A reported list as a set; `new Set(undefined)` is empty, so a missing list is kept apart. */
const reportedSet = (keys: readonly string[] | undefined): string[] | null =>
	Array.isArray(keys) ? sortedSet(keys) : null;
oracleProperty({
	id: "env-file-reported-keys",
	law: {
		statement:
			"For every file and pull, mergeEnvFile reports as written exactly the pulled keys, and as removed exactly the managed keys that were not pulled and had an assignment in the file.",
		authority:
			"mergeEnvFile JSDoc in src/env_file.ts ('Returns the keys written and the (managed) keys removed'); env pull prints both (src/commands/env_output.ts).",
		limits: "Compared as sets: whether a key is listed once or once per assignment is not checked.",
	},
	owns: ["src/env_file.ts#mergeEnvFile"],
	histories: {
		arbitrary: mergeHistory,
		runs: 100,
		fixedSeeds: [1],
		states: [
			"nothing to merge",
			"managed key on disk",
			"managed key not on disk",
		],
		constructed: [
			{
				name: "nothing to merge",
				enters: ["nothing to merge"],
				build: (generated): MergeHistory => ({
					file: generated.file,
					pull: { updates: [], managed: [] },
				}),
			},
			{
				name: "managed key on disk",
				enters: ["managed key on disk"],
				build: (generated): MergeHistory => ({
					file: {
						...generated.file,
						lines: [
							...room(generated.file.lines, MAX_LINES, 1),
							assign("NEON_AUTH_BASE_URL", "https://old.example"),
						],
					},
					pull: {
						updates: generated.pull.updates.filter(
							([key]) => key !== "NEON_AUTH_BASE_URL",
						),
						managed: ["NEON_AUTH_BASE_URL"],
					},
				}),
			},
			{
				name: "managed key not on disk",
				enters: ["managed key not on disk"],
				build: (generated): MergeHistory => ({
					file: {
						...generated.file,
						tail: null,
						afterTail: [],
						lines: generated.file.lines.filter(
							(line) =>
								line.kind !== "assign" ||
								line.key !== "NEON_AUTH_BASE_URL",
						),
					},
					pull: {
						updates: generated.pull.updates.filter(
							([key]) => key !== "NEON_AUTH_BASE_URL",
						),
						managed: ["NEON_AUTH_BASE_URL"],
					},
				}),
			},
		],
	},
	reached: (plan) => {
		const pulled = pulledKeys(plan);
		const unpulled = plan.pull.managed.filter((k) => !pulled.includes(k));
		return [
			...(pulled.length === 0 && plan.pull.managed.length === 0
				? ["nothing to merge"]
				: []),
			...(unpulled.some((k) => hasAssign(plan.file, k))
				? ["managed key on disk"]
				: []),
			...(unpulled.some((k) => !hasAssign(plan.file, k))
				? ["managed key not on disk"]
				: []),
		];
	},
	model: (plan): Reported => {
		const pulled = pulledKeys(plan);
		return {
			written: sortedSet(pulled),
			removed: sortedSet(
				plan.pull.managed.filter(
					(key) => !pulled.includes(key) && hasAssign(plan.file, key),
				),
			),
		};
	},
	driver: mergeDriver,
	check: (_plan, observations, expected) => {
		const error = errorVerdict(observations, REPORTED);
		if (error) return error;
		const reported = valueAt<Reported>(observations, "reported");
		return (
			differs(
				"reported",
				REPORTED,
				{
					written: reportedSet(reported.written),
					removed: reportedSet(reported.removed),
				},
				expected,
				"mergeEnvFile reported other keys than it wrote or removed (null: not a list)",
			) ?? pass
		);
	},
	calibrations: [
		{
			name: "a pruned key missing from removed",
			law: REPORTED,
			history: { constructed: "managed key on disk" },
			corrupt: (trace) =>
				trace.map((o) =>
					o.checkpoint === "reported"
						? {
								...o,
								value: {
									...(o.value as Reported),
									removed: [],
								},
							}
						: o,
				),
		},
	],
});
