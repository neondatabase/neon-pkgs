import {
	DEFAULT_PYTHON_ENTRYPOINT,
	type FunctionTriggerDef,
} from "@neon/config/v1";
import {
	classify,
	entryObject,
	findConfigObject,
	findEntry,
	isCodeAt,
	isCommentAt,
	lineIndent,
	lineStart,
	type ObjectEntry,
	type ObjectScan,
	type SourceKinds,
	SourceScanError,
	scanObject,
} from "./config_source.js";
import { renderKey, renderNeonConfig } from "./config_template.js";

/**
 * Edits to an existing `neon.ts`, applied as text splices so comments, formatting, and every
 * property the edit does not name survive untouched. The file is never regenerated.
 *
 * Each edit either declares something new, flips a disabled toggle on, or reports that the
 * file already declares it (`changes` is empty). A file whose layout the scanner cannot
 * place an edit into is refused with the exact lines to add by hand.
 */

export const TYPESCRIPT_EXTENSION = /\.(?:ts|mts|cts)$/;

export const asRelativeModulePath = (path: string): string =>
	path.startsWith("./") || path.startsWith("../") || path.startsWith("/")
		? path
		: `./${path}`;

export class ConfigEditError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ConfigEditError";
	}
}

export type ConfigEdit =
	| {
			kind: "service";
			service: "auth" | "data-api" | "search" | "ai-gateway";
	  }
	| {
			kind: "realtime";
			enabled: true;
			allowedOrigins?: readonly string[];
	  }
	| { kind: "realtime"; enabled: false }
	| {
			kind: "function";
			slug: string;
			name: string;
			source: string;
			env?: readonly FunctionEnvEntry[];
			/**
			 * `"process-env"` writes `KEY: process.env.KEY!` for a project whose `@neon/config`
			 * predates `{ value, required }` declarations (1.13.0).
			 */
			envForm?: "declaration" | "process-env";
			typescript?: boolean;
			/**
			 * A Python function: written one property per line, with its app and build. An app
			 * of `main:app` is left out, since neon.ts defaults to it.
			 */
			python?: { entrypoint: string; build?: string };
	  }
	| { kind: "bucket"; name: string; access?: "private" | "public_read" }
	| ({ kind: "trigger"; name: string } & FunctionTriggerDef);

export type FunctionEnvEntry = {
	name: string;
	required: boolean | "default-branch";
};

export type ConfigEditResult = {
	source: string;
	/** What changed, one line each. Empty when the file already declared the request. */
	changes: string[];
};

type Parsed = {
	source: string;
	kinds: SourceKinds;
	root: ObjectScan;
	eol: string;
	/** One level of indentation, read from the file. */
	unit: string;
};

type Step = { source: string; change?: string };

/** Top-level keys in the order the starter policy writes them. New keys land in this order. */
const KEY_ORDER: readonly string[] = [
	"auth",
	"dataApi",
	"search",
	"aiGateway",
	"functions",
	"buckets",
	"triggers",
	"preview",
	"branch",
	"envFiles",
	"experimental",
];

const keyRank = (key: string | undefined): number =>
	key === undefined ? -1 : KEY_ORDER.indexOf(key);

const unsupported = (reason: string, snippet: readonly string[]): never => {
	throw new ConfigEditError(
		`Cannot edit this neon.ts automatically: ${reason}\nDeclare it by hand:\n\n${snippet
			.map((line) => `  ${line}`)
			.join("\n")}`,
	);
};

const parse = (source: string): Parsed => {
	try {
		const kinds = classify(source);
		const root = assertPlain(
			scanObject(source, kinds, findConfigObject(source, kinds)),
		);
		const first = root.entries[0];
		const base = lineIndent(source, root.open);
		const firstIndent = first ? lineIndent(source, first.start) : base;
		const unit =
			firstIndent.startsWith(base) && firstIndent.length > base.length
				? firstIndent.slice(base.length)
				: "  ";
		return {
			source,
			kinds,
			root,
			eol: source.includes("\r\n") ? "\r\n" : "\n",
			unit,
		};
	} catch (error) {
		if (error instanceof SourceScanError) {
			throw new ConfigEditError(
				`Cannot edit this neon.ts automatically: ${error.message}.`,
			);
		}
		throw error;
	}
};

/**
 * A spread, a computed key, or a repeated key can override the property an edit just wrote,
 * so the effective value cannot be read from the text.
 */
const assertPlain = (scan: ObjectScan): ObjectScan => {
	const seen = new Set<string>();
	for (const entry of scan.entries) {
		if (entry.key === undefined || seen.has(entry.key)) {
			throw new ConfigEditError(
				"Cannot edit this neon.ts automatically: an object it edits has a spread, computed, or repeated property that could override the edit.",
			);
		}
		seen.add(entry.key);
	}
	return scan;
};

/** The object literal `entry` holds, or `undefined` when its value is anything else. */
const objectOf = (
	parsed: Parsed,
	entry: ObjectEntry,
): ObjectScan | undefined => {
	const scan = entry.keyed
		? entryObject(parsed.source, parsed.kinds, entry)
		: undefined;
	return scan && assertPlain(scan);
};

const startsLine = (source: string, index: number): boolean =>
	source.slice(lineStart(source, index), index).trim() === "";

/**
 * Where a new entry goes, as a splice into `parsed.source`. `before` places it above that
 * entry (and above the comment lines that describe it); without it the entry is appended.
 */
const insertEntry = (
	parsed: Parsed,
	scan: ObjectScan,
	lines: readonly string[],
	snippet: readonly string[],
	before?: ObjectEntry,
): string => {
	const { source, kinds, eol, unit } = parsed;
	const baseIndent = lineIndent(source, scan.open);
	const first = scan.entries[0];

	if (!first) {
		if (source.slice(scan.open + 1, scan.close).trim() !== "") {
			return unsupported(
				"the object it goes in holds only comments.",
				snippet,
			);
		}
		const indent = baseIndent + unit;
		return (
			source.slice(0, scan.open + 1) +
			eol +
			lines.map((line) => indent + line).join(eol) +
			eol +
			baseIndent +
			source.slice(scan.close)
		);
	}

	const last = scan.entries[scan.entries.length - 1];
	if (
		!startsLine(source, first.start) ||
		!source.slice(last.end, scan.close).includes("\n")
	) {
		return unsupported(
			"the object it goes in is not laid out one property per line.",
			snippet,
		);
	}
	const indent = lineIndent(source, first.start);

	if (before) {
		if (!startsLine(source, before.start)) {
			return unsupported(
				"a property sharing its line with another one.",
				snippet,
			);
		}
		let at = lineStart(source, before.start);
		// Keep a `// heading` glued to the property it describes.
		while (at > 0) {
			const previous = lineStart(source, at - 1);
			const text = source.slice(previous, at);
			const marker = previous + text.search(/\S|$/);
			if (
				previous <= scan.open ||
				!text.trim().startsWith("//") ||
				!isCommentAt(kinds, marker)
			) {
				break;
			}
			at = previous;
		}
		return (
			source.slice(0, at) +
			lines.map((line) => indent + line + eol).join("") +
			source.slice(at)
		);
	}

	let lineEnd = source.indexOf("\n", last.end);
	if (source[lineEnd - 1] === "\r") lineEnd--;
	let hasComma = false;
	for (let i = last.end; i < scan.close; i++) {
		if (!isCodeAt(kinds, i) || source[i] !== ",") continue;
		// A separator on a later line would end up after the entry appended before it.
		if (i >= lineEnd) {
			return unsupported(
				"a trailing comma on a line of its own.",
				snippet,
			);
		}
		hasComma = true;
	}
	return (
		source.slice(0, last.end) +
		(hasComma ? "" : ",") +
		source.slice(last.end, lineEnd) +
		eol +
		lines.map((line) => indent + line).join(eol) +
		source.slice(lineEnd)
	);
};

/** The first top-level entry that belongs after `key` in the starter policy's order. */
const entryAfter = (parsed: Parsed, key: string): ObjectEntry | undefined =>
	parsed.root.entries.find((entry) => keyRank(entry.key) > keyRank(key));

/**
 * `preview` still accepts `aiGateway`, `functions`, and `buckets`, and declaring the same key
 * in both places fails validation. Adding to the other home would break the file.
 */
const assertNotUnderPreview = (
	parsed: Parsed,
	key: string,
	snippet: readonly string[],
): void => {
	const preview = findEntry(parsed.root, "preview");
	if (!preview) return;
	const scan = objectOf(parsed, preview);
	if (!scan) {
		unsupported(
			`preview is not an object literal, so it may already declare ${key}.`,
			snippet,
		);
		return;
	}
	if (findEntry(scan, key)) {
		unsupported(
			`${key} is declared under the deprecated \`preview\` block. Lift it to the top level first.`,
			snippet,
		);
	}
};

type Toggle =
	| { on: true }
	| { on: false; span: [number, number]; path: string };

const readToggle = (
	parsed: Parsed,
	entry: ObjectEntry,
	key: string,
	snippet: readonly string[],
): Toggle => {
	const { source } = parsed;
	const value = source.slice(entry.valueStart, entry.valueEnd);
	if (entry.keyed && value === "true") return { on: true };
	if (entry.keyed && value === "false") {
		return {
			on: false,
			span: [entry.valueStart, entry.valueEnd],
			path: key,
		};
	}
	const object = objectOf(parsed, entry);
	if (!object) {
		return unsupported(
			`${key} is set to an expression, not true or false.`,
			snippet,
		);
	}
	const enabled = findEntry(object, "enabled");
	if (!enabled) return { on: true };
	const flag = source.slice(enabled.valueStart, enabled.valueEnd);
	if (enabled.keyed && flag === "true") return { on: true };
	if (enabled.keyed && flag === "false") {
		return {
			on: false,
			span: [enabled.valueStart, enabled.valueEnd],
			path: `${key}.enabled`,
		};
	}
	return unsupported(
		`${key}.enabled is set to an expression, not true or false.`,
		snippet,
	);
};

const setToggle = (
	parsed: Parsed,
	key: "auth" | "dataApi" | "search" | "aiGateway",
): Step => {
	const snippet = [`${key}: true,`];
	if (key === "aiGateway") assertNotUnderPreview(parsed, key, snippet);
	const entry = findEntry(parsed.root, key);
	if (!entry) {
		return {
			source: insertEntry(
				parsed,
				parsed.root,
				snippet,
				snippet,
				entryAfter(parsed, key),
			),
			change: `added ${key}: true`,
		};
	}
	const toggle = readToggle(parsed, entry, key, snippet);
	if (toggle.on) return { source: parsed.source };
	const [from, to] = toggle.span;
	return {
		source: parsed.source.slice(0, from) + "true" + parsed.source.slice(to),
		change: `set ${toggle.path}: false → true`,
	};
};

const realtimeValue = (
	edit: Extract<ConfigEdit, { kind: "realtime" }>,
): string =>
	edit.enabled && edit.allowedOrigins !== undefined
		? `{ allowedOrigins: ${JSON.stringify(edit.allowedOrigins)} }`
		: String(edit.enabled);

/** Whether an entry is `key: [ … ]` and nothing after the closing bracket. */
const isArrayLiteral = (
	{ source, kinds }: Parsed,
	{ keyed, valueStart, valueEnd }: ObjectEntry,
): boolean => {
	if (!keyed || source[valueStart] !== "[") return false;
	let depth = 0;
	for (let i = valueStart; i < valueEnd; i++) {
		if (!isCodeAt(kinds, i)) continue;
		if ("[({".includes(source[i])) depth++;
		else if ("])}".includes(source[i]) && --depth === 0) {
			return i + 1 === valueEnd;
		}
	}
	return false;
};

/**
 * Whether the `preview.realtime` object holds anything but an array literal. Its
 * `allowedOrigins` can then be a function, which `--allowed-origin` must not replace.
 */
export const hasComputedOrigins = (source: string): boolean => {
	const parsed = parse(source);
	const preview = findEntry(parsed.root, "preview");
	const realtime = preview && objectOf(parsed, preview);
	const settings = realtime && findEntry(realtime, "realtime");
	const object = settings && objectOf(parsed, settings);
	return (
		object?.entries.some((entry) => !isArrayLiteral(parsed, entry)) ?? false
	);
};

/** Set the complete Realtime desired state while preserving an existing settings object. */
const setRealtime = (
	parsed: Parsed,
	edit: Extract<ConfigEdit, { kind: "realtime" }>,
): Step => {
	const desired = realtimeValue(edit);
	const declaration = `realtime: ${desired},`;
	const snippet = ["preview: {", `${parsed.unit}${declaration}`, "},"];
	const previewEntry = findEntry(parsed.root, "preview");
	if (!previewEntry) {
		return {
			source: insertEntry(
				parsed,
				parsed.root,
				snippet,
				snippet,
				entryAfter(parsed, "preview"),
			),
			change: `added preview.realtime: ${desired}`,
		};
	}
	const preview = objectOf(parsed, previewEntry);
	if (!preview) {
		return unsupported(
			"preview is set to an expression, not an object literal.",
			snippet,
		);
	}
	const entry = findEntry(preview, "realtime");
	if (!entry) {
		return {
			source: insertEntry(parsed, preview, [declaration], snippet),
			change: `added preview.realtime: ${desired}`,
		};
	}

	const current = parsed.source.slice(entry.valueStart, entry.valueEnd);
	if (entry.keyed && current === desired) return { source: parsed.source };

	const object = objectOf(parsed, entry);
	if (edit.enabled && edit.allowedOrigins === undefined && object) {
		return { source: parsed.source };
	}

	if (edit.enabled && edit.allowedOrigins !== undefined && object) {
		const origins = JSON.stringify(edit.allowedOrigins);
		const allowedOrigins = findEntry(object, "allowedOrigins");
		if (!allowedOrigins) {
			return {
				source: insertEntry(
					parsed,
					object,
					[`allowedOrigins: ${origins},`],
					snippet,
				),
				change: `added preview.realtime.allowedOrigins: ${origins}`,
			};
		}
		if (!allowedOrigins.keyed) {
			return unsupported(
				"preview.realtime.allowedOrigins is a computed property.",
				snippet,
			);
		}
		const currentOrigins = parsed.source.slice(
			allowedOrigins.valueStart,
			allowedOrigins.valueEnd,
		);
		if (currentOrigins === origins) return { source: parsed.source };
		return {
			source:
				parsed.source.slice(0, allowedOrigins.valueStart) +
				origins +
				parsed.source.slice(allowedOrigins.valueEnd),
			change: `set preview.realtime.allowedOrigins to ${origins}`,
		};
	}

	if (
		!entry.keyed ||
		(current !== "true" && current !== "false" && !object)
	) {
		return unsupported(
			"preview.realtime is set to an expression, not a boolean or object literal.",
			snippet,
		);
	}
	return {
		source:
			parsed.source.slice(0, entry.valueStart) +
			desired +
			parsed.source.slice(entry.valueEnd),
		change: `set preview.realtime to ${desired}`,
	};
};

/**
 * Whether `dataApi` verifies a third-party IdP, in which case it does not need Neon Auth. An
 * `authProvider` that is neither literal is refused rather than assumed to be Neon's.
 */
const dataApiIsExternal = (parsed: Parsed): boolean => {
	const entry = findEntry(parsed.root, "dataApi");
	const object = entry ? objectOf(parsed, entry) : undefined;
	const provider = object ? findEntry(object, "authProvider") : undefined;
	if (!provider) return false;
	const value = parsed.source
		.slice(provider.valueStart, provider.valueEnd)
		.replace(/\s+as\s+const$/, "");
	if (provider.keyed && /^["']external["']$/.test(value)) return true;
	if (provider.keyed && /^["']neon["']$/.test(value)) return false;
	return unsupported("dataApi.authProvider is set to an expression.", [
		"auth: true,",
		"dataApi: true,",
	]);
};

/** A named entry inside `functions`, `buckets`, or `triggers`. An existing one is left as it is. */
const addNamed = (
	parsed: Parsed,
	container: "functions" | "buckets" | "triggers",
	name: string,
	entryLines: readonly string[],
): Step => {
	const block = [
		`${container}: {`,
		...entryLines.map((line) => parsed.unit + line),
		"},",
	];
	assertNotUnderPreview(parsed, container, block);
	const entry = findEntry(parsed.root, container);
	if (!entry) {
		return {
			source: insertEntry(
				parsed,
				parsed.root,
				block,
				block,
				entryAfter(parsed, container),
			),
			change: `added ${container}.${name}`,
		};
	}
	const object = objectOf(parsed, entry);
	if (!object) {
		return unsupported(`${container} is not an object literal.`, block);
	}
	if (findEntry(object, name)) return { source: parsed.source };
	return {
		source: insertEntry(parsed, object, entryLines, block),
		change: `added ${container}.${name}`,
	};
};

/** How neon.ts declares the bucket `name`. `"other"` is public, or not a literal to read. */
export const declaredBucket = (
	source: string,
	name: string,
): "private" | "other" | undefined => {
	const parsed = parse(source);
	const preview = findEntry(parsed.root, "preview");
	const beta = preview && objectOf(parsed, preview);
	const buckets =
		findEntry(parsed.root, "buckets") ??
		(beta && findEntry(beta, "buckets"));
	const object = buckets && objectOf(parsed, buckets);
	const entry = object && findEntry(object, name);
	if (!entry) return undefined;
	const bucket = entryObject(source, parsed.kinds, entry);
	return bucket?.entries.every(
		({ key, valueStart, valueEnd }) =>
			key === "access" &&
			/^["']private["']$/.test(source.slice(valueStart, valueEnd)),
	)
		? "private"
		: "other";
};

const renderTrigger = (
	trigger: Extract<ConfigEdit, { kind: "trigger" }>,
): string => {
	const fields: Record<string, string | boolean | undefined> =
		trigger.type === "schedule"
			? {
					type: trigger.type,
					function: trigger.function,
					cron: trigger.cron,
					functionPath: trigger.functionPath,
					enabled: trigger.enabled,
				}
			: {
					type: trigger.type,
					function: trigger.function,
					bucket: trigger.bucket,
					prefix: trigger.prefix,
					functionPath: trigger.functionPath,
					enabled: trigger.enabled,
				};
	return `{ ${Object.entries(fields)
		.flatMap(([key, value]) =>
			value === undefined ? [] : [`${key}: ${JSON.stringify(value)}`],
		)
		.join(", ")} }`;
};

const apply = (source: string, edit: ConfigEdit): ConfigEditResult => {
	const steps: Step[] = [];
	let current = source;
	const run = (build: (parsed: Parsed) => Step): void => {
		const step = build(parse(current));
		current = step.source;
		steps.push(step);
	};

	switch (edit.kind) {
		case "realtime":
			run((parsed) => setRealtime(parsed, edit));
			break;
		case "service":
			if (edit.service === "auth") {
				run((parsed) => setToggle(parsed, "auth"));
			} else if (edit.service === "ai-gateway") {
				run((parsed) => setToggle(parsed, "aiGateway"));
			} else if (edit.service === "search") {
				run((parsed) => setToggle(parsed, "search"));
			} else {
				// The default Data API provider verifies Neon Auth tokens, and `defineConfig`
				// rejects `dataApi` without `auth`.
				if (!dataApiIsExternal(parse(current))) {
					run((parsed) => setToggle(parsed, "auth"));
				}
				run((parsed) => setToggle(parsed, "dataApi"));
			}
			break;
		case "function": {
			const assertion = edit.typescript === false ? "" : "!";
			const env = edit.env?.length
				? `{ ${edit.env
						.map(({ name, required }) =>
							edit.envForm === "process-env"
								? `${renderKey(name)}: process.env.${name}${assertion}`
								: `${renderKey(name)}: { value: process.env.${name}, required: ${JSON.stringify(required)} }`,
						)
						.join(", ")} }`
				: undefined;
			const { python } = edit;
			run((parsed) =>
				addNamed(
					parsed,
					"functions",
					edit.slug,
					python
						? [
								`${renderKey(edit.slug)}: {`,
								...[
									`name: ${JSON.stringify(edit.name)},`,
									`source: ${JSON.stringify(edit.source)},`,
									'runtime: "python314",',
									...(python.entrypoint !==
									DEFAULT_PYTHON_ENTRYPOINT
										? [
												`entrypoint: ${JSON.stringify(python.entrypoint)},`,
											]
										: []),
									...(python.build !== undefined
										? [
												`build: ${JSON.stringify(python.build)},`,
											]
										: []),
									...(env ? [`env: ${env},`] : []),
								].map((line) => parsed.unit + line),
								"},",
							]
						: [
								`${renderKey(edit.slug)}: { name: ${JSON.stringify(edit.name)}, source: ${JSON.stringify(edit.source)}${env ? `, env: ${env}` : ""} },`,
							],
				),
			);
			break;
		}
		case "bucket": {
			const access = edit.access
				? ` access: ${JSON.stringify(edit.access)} `
				: "";
			run((parsed) =>
				addNamed(parsed, "buckets", edit.name, [
					`${renderKey(edit.name)}: {${access}},`,
				]),
			);
			break;
		}
		case "trigger":
			run((parsed) =>
				addNamed(parsed, "triggers", edit.name, [
					`${renderKey(edit.name)}: ${renderTrigger(edit)},`,
				]),
			);
			break;
	}

	return {
		source: current,
		changes: steps.flatMap((step) => (step.change ? [step.change] : [])),
	};
};

/**
 * Apply `edit` to the text of a `neon.ts`. The result is re-read before it is returned: a
 * splice the scanner cannot find its own edit in is a bug in the splice, and it throws
 * instead of handing back a file that does not declare what was asked for.
 */
export const editNeonConfig = (
	source: string,
	edit: ConfigEdit,
): ConfigEditResult => {
	const result = apply(source, edit);
	if (
		result.changes.length > 0 &&
		apply(result.source, edit).changes.length > 0
	) {
		throw new ConfigEditError(
			"Editing neon.ts would not produce a file that declares the requested change. Nothing was written.",
		);
	}
	return result;
};

const TOGGLE_KEYS = ["auth", "dataApi", "search", "aiGateway"] as const;

const isToggleKey = (key: string): key is (typeof TOGGLE_KEYS)[number] =>
	TOGGLE_KEYS.some((toggle) => toggle === key);

/** Declared per name, so two files can each contribute some. */
const NAMED_ENTRIES = ["functions", "buckets", "triggers", "preview"];

/**
 * `base` plus every declaration of `added` it lacks. `added` is a neon.ts this CLI wrote, whose
 * entries refer to nothing outside themselves. Throws {@link ConfigEditError} when the two
 * declare something differently.
 */
export const mergeNeonConfigs = (base: string, added: string): string => {
	const from = parse(added);
	return from.root.entries.reduce(
		(source, entry) => mergeEntry(source, [], from, entry),
		base,
	);
};

const entryValue = (parsed: Parsed, entry: ObjectEntry): string =>
	parsed.source
		.slice(entry.valueStart, entry.valueEnd)
		.replace(/\s+/g, " ")
		.trim();

const mergeEntry = (
	source: string,
	path: readonly string[],
	from: Parsed,
	entry: ObjectEntry,
): string => {
	const key = entry.key ?? "";
	const value = entryValue(from, entry);
	// `auth: false` in the starter policy declares nothing.
	if (value === "false") return source;

	const parsed = parse(source);
	const parent = path.reduce<ObjectScan | undefined>((scan, name) => {
		const child = scan && findEntry(scan, name);
		return child && objectOf(parsed, child);
	}, parsed.root);
	const declared = [...path, key].join(".");
	const conflict = (): never => {
		throw new ConfigEditError(
			`Both neon.ts files declare ${declared}, in different ways.`,
		);
	};
	if (!parent) return conflict();

	const existing = findEntry(parent, key);
	if (!existing) {
		const indent = lineIndent(from.source, entry.start);
		const lines = `${from.source.slice(entry.start, entry.end)},`
			.split(/\r?\n/)
			.map((line) =>
				line.startsWith(indent) ? line.slice(indent.length) : line,
			);
		if (path.length === 0) assertNotUnderPreview(parsed, key, lines);
		return insertEntry(
			parsed,
			parent,
			lines,
			lines,
			path.length === 0 ? entryAfter(parsed, key) : undefined,
		);
	}

	const current = entryValue(parsed, existing);
	if (current === value) return source;
	if (path.length === 0 && value === "true" && isToggleKey(key)) {
		return setToggle(parsed, key).source;
	}
	if (value === "true") {
		return current === "false"
			? source.slice(0, existing.valueStart) +
					value +
					source.slice(existing.valueEnd)
			: source;
	}
	if (path.length === 0 && NAMED_ENTRIES.includes(key)) {
		const children = objectOf(from, entry);
		if (!children) return conflict();
		return children.entries.reduce(
			(merged, child) => mergeEntry(merged, [key], from, child),
			source,
		);
	}
	return key === "branch" && value === starterBranchPolicy()
		? source
		: conflict();
};

const starterBranchPolicy = (): string | undefined => {
	const starter = parse(renderNeonConfig([]));
	const branch = findEntry(starter.root, "branch");
	return branch && entryValue(starter, branch);
};
