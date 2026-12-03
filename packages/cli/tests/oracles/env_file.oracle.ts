/*
This oracle owns the dotenv file that `neon env pull` writes through `mergeEnvFile` and that
`neon dev`, `env pull` and `functions new` read back through `readEnvFile`. It owns
`src/env_file.ts#mergeEnvFile` and `src/env_file.ts#readEnvFile`.

```ts
mergeEnvFile(".env.local", { DATABASE_URL: url })   // → every DATABASE_URL line in the file carries url
mergeEnvFile(path, updates, { managedKeys })        // → the user's own lines kept byte for byte, in order
readEnvFile(path) after mergeEnvFile(path, { K: v }) // → { K: v } for every string v
readEnvFile(crlfFile)                                // → the same map as the LF file
mergeEnvFile twice with the same updates             // → the same file as once
mergeEnvFile(path, updates, { managedKeys })        // → { written: the pulled keys, removed: the pruned keys }
```

Why does a pull that reports `DATABASE_URL` as written leave the app on the old branch? Because
`.env.local` can hold `DATABASE_URL` twice, every dotenv reader takes the last line, and a merge
that rewrites only the first line leaves the stale one in charge.

Three parts make the behavior necessary. The pulled keys are the `updates` a pull writes. The
managed keys are the Neon-owned keys a pull prunes when the branch no longer has them. The user
lines are everything else: comments, blank lines, and assignments of keys that are neither
pulled nor managed.

The laws:

- Round trip: for every key and every JavaScript string without lone surrogates, `readEnvFile`
  returns the value `mergeEnvFile` wrote. Its JSDoc says reading matches "the quoting
  mergeEnvFile writes" (env_file.ts:148), and `formatLine` quotes any whitespace, line breaks
  included (env_file.ts:221). A caller sees a broken value or a missing key when it fails.
- Pulled values win: for every file, every set of pulled keys and every set of managed keys,
  each assignment line of a pulled key carries the pulled value, and no assignment line remains
  for a managed key that was not pulled. `env pull` "write[s] the branch's current Neon vars and
  prune[s] any Neon-owned vars the branch no longer has" (commands/env.ts:429).
- User lines untouched: for every file, each user line survives byte for byte and in order;
  only blank lines at the end of the file may go. "A user's own lines are never touched"
  (env_file.ts:61); the merge preserves "comments, blank lines, unrelated keys" and "the file's
  existing order" (env_file.ts:66).
- Either line ending: for every file, `readEnvFile` returns each key assigned once with its
  value, and the same map whether lines end in LF or CRLF. Only "comments, blank lines, and
  non-assignment lines are ignored" (env_file.ts:150), and `neon dev` runs on Windows
  (commands/dev.ts:249).
- Same pull twice: for every file and pull, merging the same pull twice gives the same file as
  merging it once. "The values a pull writes have to survive the next pull"
  (commands/env.test.ts:729).
- Reported keys: for every file and pull, `written` holds exactly the pulled keys and `removed`
  exactly the managed keys that were not pulled and had a line in the file. `mergeEnvFile`
  "Returns the keys written and the (managed) keys removed" (env_file.ts:71), and `env pull`
  prints both.

The model reads only the generated plan: the user lines with their values and quoting, and the
pull. It renders the file itself, predicts the pulled and pruned keys, the surviving user lines,
and the singly assigned keys' values. The driver writes the rendered file to a temporary
directory, calls `mergeEnvFile` and `readEnvFile` on it, and records the file's text, the keys
`mergeEnvFile` reports, and the map read back. The check decodes assignment lines with the
documented quoting: double quotes with `\"`, `\\`, `\n` and `\r` escapes, single quotes taken
literally, bare values trimmed.

Limits: values with lone surrogates cannot be written to a UTF-8 file, so no history holds one.
What `dotenv` and `@next/env` read from the written file is not checked: they do not unescape
`\"` or `\\`. Which value wins when a user's file assigns a key twice and the pull does not
touch it is not checked. Whether `removed` names a key once or once per removed line is not
checked: the reported keys are compared as sets.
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

/** Keys drawn from a small pool, so user lines, pulled keys and managed keys collide. */
const KEYS = [
	"DATABASE_URL",
	"DATABASE_URL_UNPOOLED",
	"NEON_AUTH_BASE_URL",
	"PGHOST",
	"FOO",
	"APP_SECRET",
] as const;
const MAX_LINES = 8;
const MAX_UPDATES = 4;
/** Names that shadow `Object.prototype` members are valid env var names too. */
const ROUND_TRIP_KEYS = [...KEYS, "__proto__", "constructor"] as const;

const chars = (s: string) => Array.from(s);
const ascii = fc.string({ unit: "grapheme-ascii", minLength: 1, maxLength: 1 });
const special = fc.constantFrom(...chars(" #\"'=\\\t$`é日😀"));
/** A value with no line break: what one dotenv line can hold. */
const lineSafeValue = fc.string({
	unit: fc.oneof(ascii, special),
	maxLength: 48,
});
/** Any string a pull could write, line breaks and control characters included. */
const anyValue = fc.oneof(
	lineSafeValue,
	fc.string({ unit: "binary", maxLength: 48 }),
);

type Quote = "none" | "double" | "single";
type UserLine =
	| { kind: "comment"; text: string }
	| { kind: "blank"; text: string }
	| {
			kind: "assign";
			key: string;
			value: string;
			quote: Quote;
			exported: boolean;
			spaced: boolean;
	  };
type EnvFile = {
	lines: UserLine[];
	ending: "\n" | "\r\n";
	finalNewline: boolean;
};
type Pull = { updates: [string, string][]; managed: string[] };
type MergeHistory = { file: EnvFile; pull: Pull };
type RoundTripHistory = { updates: [string, string][] };
type ReadHistory = { file: EnvFile };

const assignLine = (quote: Quote, value: fc.Arbitrary<string>) =>
	fc.record({
		kind: fc.constant("assign" as const),
		key: fc.constantFrom(...KEYS),
		value,
		quote: fc.constant(quote),
		exported: fc.boolean(),
		spaced: fc.boolean(),
	});
const userLine: fc.Arbitrary<UserLine> = fc.oneof(
	fc.record({
		kind: fc.constant("comment" as const),
		text: fc.string({ unit: "grapheme-ascii", maxLength: 24 }),
	}),
	fc.record({
		kind: fc.constant("blank" as const),
		text: fc.constantFrom("", "  "),
	}),
	assignLine(
		"none",
		fc.string({
			unit: fc.constantFrom(
				...chars(
					"abcdefghijklmnopqrstuvwxyzABCXYZ0123456789:/@._?=&%+-",
				),
			),
			maxLength: 24,
		}),
	),
	assignLine("double", lineSafeValue),
	assignLine(
		"single",
		fc.string({
			unit: fc.constantFrom(...chars('ab Z9#"=\\$:/@.é日')),
			maxLength: 24,
		}),
	),
);
const envFile: fc.Arbitrary<EnvFile> = fc.record({
	lines: fc.array(userLine, { maxLength: MAX_LINES }),
	ending: fc.constantFrom("\n" as const, "\r\n" as const),
	finalNewline: fc.boolean(),
});
const updatesOf = (keys: readonly string[], value: fc.Arbitrary<string>) =>
	fc.uniqueArray(fc.tuple(fc.constantFrom(...keys), value), {
		selector: (entry) => entry[0],
		maxLength: MAX_UPDATES,
	});
const pullOf = (value: fc.Arbitrary<string>): fc.Arbitrary<Pull> =>
	fc.record({
		updates: updatesOf(KEYS, value),
		managed: fc.subarray([...KEYS]),
	});
const mergeHistory = (value: fc.Arbitrary<string>) =>
	fc.record({ file: envFile, pull: pullOf(value) });

// Model: the documented dotenv format, written without production's helpers.

/** Room for the lines and keys a constructed history adds to a generated one. */
const room = <T>(items: readonly T[], max: number, added: number): T[] =>
	items.slice(0, max - added);

const LINE_BREAK = /[\n\r\u2028\u2029]/;

const renderLine = (line: UserLine): string => {
	if (line.kind === "comment") return `# ${line.text}`;
	if (line.kind === "blank") return line.text;
	const value =
		line.quote === "double"
			? `"${line.value.replace(/[\\"]/g, (c) => `\\${c}`)}"`
			: line.quote === "single"
				? `'${line.value}'`
				: line.value;
	return `${line.exported ? "export " : ""}${line.key}${line.spaced ? " = " : "="}${value}`;
};

const renderFile = (file: EnvFile, ending = file.ending): string =>
	file.lines.length === 0
		? ""
		: file.lines.map(renderLine).join(ending) +
			(file.finalNewline ? ending : "");

/** Split file text into lines, without the empty string after a final newline. */
const linesOf = (content: string): string[] => {
	if (content === "") return [];
	const lines = content.split("\n");
	return lines[lines.length - 1] === "" ? lines.slice(0, -1) : lines;
};

const keyOf = (line: string): string | null =>
	/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line)?.[1] ?? null;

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

/** The documented reading of one assignment line, or null for any other line. */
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

const trimTrailingBlankLines = (lines: string[]): string[] => {
	const out = [...lines];
	while (out.length > 0 && out[out.length - 1]?.trim() === "") out.pop();
	return out;
};

/** User lines: every line that assigns neither a pulled nor a managed key. */
const userLinesOf = (content: string, pull: Pull): string[] => {
	const touched = new Set([
		...pull.updates.map(([key]) => key),
		...pull.managed,
	]);
	return trimTrailingBlankLines(
		linesOf(content).filter((line) => {
			const key = keyOf(line);
			return key === null || !touched.has(key);
		}),
	);
};

const sortedEntries = (map: Record<string, string>): [string, string][] =>
	Object.entries(map).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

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
	file.lines.some((line) => line.kind === "assign" && line.key === key);
const assignCount = (file: EnvFile, key: string) =>
	file.lines.filter((line) => line.kind === "assign" && line.key === key)
		.length;

// Round trip

const ROUND_TRIP = "round trip";
oracleProperty({
	id: "env-file-round-trip",
	law: {
		statement:
			"For every key and every string without lone surrogates, readEnvFile returns the value mergeEnvFile wrote.",
		authority:
			"src/env_file.ts:148 (readEnvFile reads 'the quoting mergeEnvFile writes'); src/env_file.ts:221 (formatLine quotes whitespace).",
		limits: "Writes into a new file only; files with existing lines are the other laws' domain. Lone surrogates cannot be written as UTF-8.",
	},
	owns: ["src/env_file.ts#mergeEnvFile", "src/env_file.ts#readEnvFile"],
	histories: {
		arbitrary: fc.record({ updates: updatesOf(ROUND_TRIP_KEYS, anyValue) }),
		runs: 100,
		fixedSeeds: [1],
		states: [
			"value needs quotes",
			"line break in value",
			"line separator in value",
			"prototype-named key",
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
							"-----BEGIN KEY-----\nabc\n-----END KEY-----",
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
	],
	model: (plan) =>
		[...plan.updates].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
	driver: (plan, observe) =>
		inTempDir(observe, (dir) => {
			const path = join(dir, ".env.local");
			mergeEnvFile(path, Object.fromEntries(plan.updates));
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
					.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
			);
		}),
	check: (_plan, observations, expected) =>
		errorVerdict(observations, ROUND_TRIP) ??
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
			"For every file, pull and set of managed keys, each assignment line of a pulled key carries the pulled value, at least one such line exists, and no assignment line remains for a managed key that was not pulled.",
		authority:
			"src/commands/env.ts:429 ('write the branch's current Neon vars and prune any Neon-owned vars the branch no longer has'); src/env_file.ts:66 ('Keys present in both are updated in place').",
		limits: "Pulled values have no line break; the round trip law owns line breaks.",
	},
	owns: ["src/env_file.ts#mergeEnvFile"],
	histories: {
		arbitrary: mergeHistory(lineSafeValue),
		runs: 100,
		fixedSeeds: [1],
		states: ["managed key pruned", "pulled key twice on disk"],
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
							{
								kind: "assign",
								key: "NEON_AUTH_BASE_URL",
								value: "https://old.example",
								quote: "none",
								exported: false,
								spaced: false,
							},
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
				build: (generated): MergeHistory => {
					const old = (value: string): UserLine => ({
						kind: "assign",
						key: "DATABASE_URL",
						value,
						quote: "none",
						exported: false,
						spaced: false,
					});
					return {
						file: {
							...generated.file,
							lines: [
								old("old1"),
								...room(generated.file.lines, MAX_LINES, 2),
								old("old2"),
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
					};
				},
			},
		],
	},
	reached: (plan) => {
		const pulled = plan.pull.updates.map(([key]) => key);
		return [
			...(plan.pull.managed.some(
				(k) => !pulled.includes(k) && hasAssign(plan.file, k),
			)
				? ["managed key pruned"]
				: []),
			...(pulled.some((k) => assignCount(plan.file, k) >= 2)
				? ["pulled key twice on disk"]
				: []),
			...(pulled.some((k) => hasAssign(plan.file, k))
				? ["pulled key already on disk"]
				: []),
		];
	},
	model: (plan) => {
		const pulled = plan.pull.updates.map(([key]) => key);
		return {
			values: plan.pull.updates,
			pruned: plan.pull.managed.filter((key) => !pulled.includes(key)),
		};
	},
	driver: mergeDriver,
	check: (_plan, observations, expected) => {
		const error = errorVerdict(observations, PULLED_WIN);
		if (error) return error;
		const content = valueAt<string>(observations, "content");
		const values = new Map(expected.values);
		const seen = new Set<string>();
		for (const line of linesOf(content)) {
			const assignment = decodeAssignment(line);
			if (!assignment) continue;
			const owed = values.get(assignment.key);
			if (owed !== undefined) {
				if (assignment.value !== owed)
					return violation(
						"content",
						`the line ${JSON.stringify(line)} still assigns ${assignment.key} a value other than the pulled one`,
						PULLED_WIN,
						{ actual: assignment.value, expected: owed },
					);
				seen.add(assignment.key);
			}
			if (expected.pruned.includes(assignment.key))
				return violation(
					"content",
					`the managed key ${assignment.key} was not pulled but its line ${JSON.stringify(line)} remains`,
					PULLED_WIN,
				);
		}
		const missing = [...values.keys()].filter((key) => !seen.has(key));
		return missing.length > 0
			? violation(
					"content",
					`no line assigns the pulled keys ${missing.join(", ")}`,
					PULLED_WIN,
				)
			: pass;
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
	],
});

// User lines untouched

const USER_LINES = "user lines untouched";
oracleProperty({
	id: "env-file-user-lines-untouched",
	law: {
		statement:
			"For every file and pull, each line that assigns neither a pulled nor a managed key survives byte for byte and in order; only blank lines at the end of the file may go.",
		authority:
			"src/env_file.ts:61 ('a user's own lines are never touched'); src/env_file.ts:66 (preserving comments, blank lines, unrelated keys and the file's existing order).",
		limits: "Pulled values have no line break; the round trip law owns line breaks. User values span one line each.",
	},
	owns: ["src/env_file.ts#mergeEnvFile"],
	histories: {
		arbitrary: mergeHistory(lineSafeValue),
		runs: 100,
		fixedSeeds: [1],
		states: ["user lines around pulled lines", "crlf file"],
		constructed: [
			{
				name: "user lines around pulled lines",
				enters: ["user lines around pulled lines"],
				build: (generated): MergeHistory => ({
					file: {
						ending: "\n",
						finalNewline: true,
						lines: [
							{ kind: "comment", text: "mine" },
							{
								kind: "assign",
								key: "FOO",
								value: "bar",
								quote: "none",
								exported: false,
								spaced: true,
							},
							{
								kind: "assign",
								key: "DATABASE_URL",
								value: "old",
								quote: "none",
								exported: false,
								spaced: false,
							},
							{ kind: "blank", text: "" },
							{
								kind: "assign",
								key: "APP_SECRET",
								value: "a b",
								quote: "single",
								exported: true,
								spaced: false,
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
		],
	},
	reached: (plan) => {
		const touched = new Set([
			...plan.pull.updates.map(([key]) => key),
			...plan.pull.managed,
		]);
		const user = plan.file.lines.filter(
			(l) => l.kind !== "assign" || !touched.has(l.key),
		);
		return [
			...(user.length > 0 &&
			plan.file.lines.some(
				(l) => l.kind === "assign" && touched.has(l.key),
			)
				? ["user lines around pulled lines"]
				: []),
			...(plan.file.ending === "\r\n" && plan.file.lines.length > 0
				? ["crlf file"]
				: []),
		];
	},
	model: (plan) => userLinesOf(renderFile(plan.file), plan.pull),
	driver: mergeDriver,
	check: (plan, observations, expected) =>
		errorVerdict(observations, USER_LINES) ??
		differs(
			"content",
			USER_LINES,
			userLinesOf(valueAt<string>(observations, "content"), plan.pull),
			expected,
			"a user line changed, moved or went missing",
		) ??
		pass,
	calibrations: [
		{
			name: "the user's comment dropped",
			law: USER_LINES,
			history: { constructed: "user lines around pulled lines" },
			corrupt: (trace) =>
				trace.map((o) =>
					o.checkpoint === "content"
						? {
								...o,
								value: String(o.value).replace("# mine\n", ""),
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
			"For every file, readEnvFile returns each key assigned once with its value, and the same map whether the lines end in LF or CRLF.",
		authority:
			"src/env_file.ts:150 (only 'comments, blank lines, and non-assignment lines are ignored'); src/commands/dev.ts:249 (neon dev supports Windows).",
		limits: "Which value wins for a key assigned twice is not checked. Values span one line each.",
	},
	owns: ["src/env_file.ts#readEnvFile"],
	histories: {
		arbitrary: fc.record({ file: envFile }),
		runs: 100,
		fixedSeeds: [1],
		states: ["no assignment", "assignment"],
		constructed: [
			{
				name: "no assignment",
				enters: ["no assignment"],
				build: (generated): ReadHistory => ({
					file: {
						...generated.file,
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
							{
								kind: "assign",
								key: "FOO",
								value: "bar",
								quote: "none",
								exported: false,
								spaced: false,
							},
						],
					},
				}),
			},
		],
	},
	reached: (plan) => [
		plan.file.lines.some((l) => l.kind === "assign")
			? "assignment"
			: "no assignment",
	],
	model: (plan) =>
		plan.file.lines.flatMap((line): [string, string][] =>
			line.kind === "assign" && assignCount(plan.file, line.key) === 1
				? [[line.key, line.value]]
				: [],
		),
	driver: (plan, observe) =>
		inTempDir(observe, (dir) => {
			const lf = join(dir, "lf.env");
			const crlf = join(dir, "crlf.env");
			writeFileSync(lf, renderFile(plan.file, "\n"));
			writeFileSync(crlf, renderFile(plan.file, "\r\n"));
			observe("lf", sortedEntries(readEnvFile(lf)));
			observe("crlf", sortedEntries(readEnvFile(crlf)));
		}),
	check: (_plan, observations, expected) => {
		const error = errorVerdict(observations, LINE_ENDINGS);
		if (error) return error;
		const lf = valueAt<[string, string][]>(observations, "lf");
		const crlf = valueAt<[string, string][]>(observations, "crlf");
		const owed = (read: [string, string][]) =>
			expected.map(([key]): [string, string | null] => [
				key,
				read.find(([k]) => k === key)?.[1] ?? null,
			]);
		return (
			differs(
				"lf",
				LINE_ENDINGS,
				owed(lf),
				expected,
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
			"src/commands/env.test.ts:729 ('The values a pull writes have to survive the next pull'); a setter is idempotent when set to the same value.",
		limits: "Lone surrogates cannot be written as UTF-8.",
	},
	owns: ["src/env_file.ts#mergeEnvFile"],
	histories: {
		arbitrary: mergeHistory(anyValue),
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
oracleProperty({
	id: "env-file-reported-keys",
	law: {
		statement:
			"For every file and pull, mergeEnvFile reports as written exactly the pulled keys, and as removed exactly the managed keys that were not pulled and had a line in the file.",
		authority:
			"src/env_file.ts:71 ('Returns the keys written and the (managed) keys removed'); src/commands/env.ts prints both after a pull.",
		limits: "Compared as sets: whether a key is listed once or once per line is not checked. Pulled values have no line break.",
	},
	owns: ["src/env_file.ts#mergeEnvFile"],
	histories: {
		arbitrary: mergeHistory(lineSafeValue),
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
							{
								kind: "assign",
								key: "NEON_AUTH_BASE_URL",
								value: "https://old.example",
								quote: "none",
								exported: false,
								spaced: false,
							},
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
		const pulled = plan.pull.updates.map(([key]) => key);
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
		const pulled = plan.pull.updates.map(([key]) => key);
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
					written: sortedSet(reported.written),
					removed: sortedSet(reported.removed),
				},
				expected,
				"mergeEnvFile reported other keys than it wrote or removed",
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
