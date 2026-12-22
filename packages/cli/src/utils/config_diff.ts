import type { AppliedChange, ConflictReport } from "@neon/config-runtime";
import chalk from "chalk";

/**
 * A single field-level change for the settings diff. `current` is omitted when
 * there is no known "before" value (a freshly applied/planned update carries
 * only the new value — see the Phase-1 note in `reportPushResult`), in which
 * case the line renders as `field → desired` instead of `current → desired`.
 */
type FieldChange = {
	field: string;
	current?: string;
	desired: string;
};

const UNSET = "(unset)";

type Paint = (s: string) => string;

/**
 * Shared palette for the config diff, matching `neon diff`'s `git diff` styling
 * (bold headers, red "before", green "after", dim connective glyphs). When
 * `color` is false every entry is the identity function, so the identical layout
 * renders without ANSI codes for `--no-color`, non-TTY pipes, and test snapshots.
 */
const palette = (
	color: boolean,
): {
	title: Paint;
	group: Paint;
	added: Paint;
	removed: Paint;
	arrow: Paint;
} => {
	const id: Paint = (s) => s;
	if (!color) {
		return { title: id, group: id, added: id, removed: id, arrow: id };
	}
	return {
		title: (s) => chalk.bold(s),
		group: (s) => chalk.bold(s),
		added: (s) => chalk.green(s),
		removed: (s) => chalk.red(s),
		arrow: (s) => chalk.dim(s),
	};
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const stringifyValue = (value: unknown): string => {
	if (value === undefined || value === null || value === "") return UNSET;
	return typeof value === "object" ? JSON.stringify(value) : String(value);
};

/**
 * Scalars and lists get one line. Object settings get one `field.key`
 * line per key across both sides.
 * Data API settings are a patch against a full snapshot: keys omitted
 * from the policy stay on the branch.
 */
const expandField = (
	field: string,
	current: unknown,
	desired: unknown,
): FieldChange[] => {
	if (isPlainObject(current) || isPlainObject(desired)) {
		const cur = isPlainObject(current) ? current : {};
		const des = isPlainObject(desired) ? desired : {};
		const keys =
			field === "dataApi.settings"
				? Object.keys(des)
				: [...new Set([...Object.keys(cur), ...Object.keys(des)])];
		return keys.sort().map((key) => ({
			field: `${field}.${key}`,
			...(key in cur ? { current: stringifyValue(cur[key]) } : {}),
			desired: stringifyValue(des[key]),
		}));
	}
	return [
		{
			field,
			...(current !== undefined
				? { current: stringifyValue(current) }
				: {}),
			desired: stringifyValue(desired),
		},
	];
};

/** Render the indented `field  current → desired` lines for one branch group. */
const renderFieldLines = (
	fields: FieldChange[],
	paint: ReturnType<typeof palette>,
): string[] => {
	const width = fields.reduce((max, f) => Math.max(max, f.field.length), 0);
	return fields.map((f) => {
		const name = f.field.padEnd(width);
		const arrow = paint.arrow("→");
		return f.current !== undefined
			? `      ${name}  ${paint.removed(f.current)} ${arrow} ${paint.added(f.desired)}`
			: `      ${name}  ${arrow} ${paint.added(f.desired)}`;
	});
};

/** Group field changes by branch, each block sorted alphabetically by field. */
const renderBranchGroups = (
	byBranch: Map<string, FieldChange[]>,
	paint: ReturnType<typeof palette>,
): string[] => {
	const lines: string[] = [];
	const groups = [...byBranch.entries()].sort((a, b) =>
		a[0].localeCompare(b[0]),
	);
	for (const [branch, fields] of groups) {
		const sorted = [...fields].sort((a, b) =>
			a.field.localeCompare(b.field),
		);
		lines.push(`  ${paint.group(`~ ${branch}`)}`);
		lines.push(...renderFieldLines(sorted, paint));
	}
	return lines;
};

/** Friendly label for a service change identifier (`bucket:x` → `bucket x`). */
const serviceLabel = (
	identifier: string,
	details?: AppliedChange["details"],
): string => {
	if (identifier === "auth") return "Neon Auth";
	if (identifier === "dataApi") return "Data API";
	if (identifier === "realtime") return "Realtime";
	if (identifier === "search") {
		const extensions = stringList(details?.extensions);
		return extensions.length > 0 &&
			typeof details?.databaseName === "string"
			? `Lakebase Search (${extensions.join(", ")} in ${details.databaseName})`
			: "Lakebase Search";
	}
	if (identifier.startsWith("bucket:")) {
		return `bucket ${identifier.slice("bucket:".length)}`;
	}
	if (identifier.startsWith("function:")) {
		return `function ${identifier.slice("function:".length)}`;
	}
	if (identifier.startsWith("domain:")) {
		const domain = identifier.slice("domain:".length);
		const previous =
			typeof details?.previousSlug === "string"
				? details.previousSlug
				: undefined;
		const slug =
			typeof details?.slug === "string" ? details.slug : undefined;
		if (previous !== undefined && slug !== undefined) {
			return `domain ${domain}: ${previous} → ${slug}`;
		}
		if (slug !== undefined) {
			return `domain ${domain} -> ${slug}`;
		}
		return `domain ${domain}`;
	}
	return identifier;
};

/**
 * The desired-only field changes for an applied/planned **branch** update. The
 * synthesized `AppliedChange.details` carry the new value keyed by `field`
 * (`parent`→`parent`, `ttl`→`expiresAt`, `protected`→`protected`,
 * `computeSettings`→`settings`); the previous value isn't threaded through in
 * Phase 1, so these render as `field → desired` (no red "before"). Object
 * settings expand into sub-fields.
 *
 * `parent` only ever arrives from a branch creation (it cannot be changed
 * afterwards), where it reports the parent the policy named.
 */
const appliedBranchFields = (change: AppliedChange): FieldChange[] => {
	const details = change.details ?? {};
	const field = typeof details.field === "string" ? details.field : "setting";
	switch (field) {
		case "parent":
			return expandField("parent", undefined, details.parent);
		case "ttl":
			return expandField("ttl", undefined, details.expiresAt);
		case "protected":
			return expandField("protected", undefined, details.protected);
		case "computeSettings":
			return expandField("computeSettings", undefined, details.settings);
		default:
			return expandField(field, undefined, details.settings);
	}
};

const serviceFieldChanges = (change: AppliedChange): FieldChange[] => {
	const changes = change.details?.changes;
	if (!Array.isArray(changes)) return [];
	return changes.flatMap((entry: unknown) =>
		isPlainObject(entry) && typeof entry.field === "string"
			? expandField(entry.field, entry.current, entry.desired)
			: [],
	);
};

const stringList = (value: unknown): string[] =>
	Array.isArray(value)
		? value.filter((entry): entry is string => typeof entry === "string")
		: [];

const functionEnvLines = (
	change: AppliedChange,
	paint: ReturnType<typeof palette>,
): string[] => {
	const rows: [
		label: string,
		keys: string[],
		paintKeys: (s: string) => string,
	][] = [
		["env set", stringList(change.details?.envSet), paint.added],
		["env unset", stringList(change.details?.envUnset), paint.removed],
		["config set", stringList(change.details?.configSet), paint.added],
		[
			"config unset",
			stringList(change.details?.configUnset),
			paint.removed,
		],
	];
	const present = rows.filter(([, keys]) => keys.length > 0);
	const widest = present.some(([label]) => label.startsWith("config"))
		? "config unset"
		: "env unset";
	const width = widest.length + 2;
	return present.map(
		([label, keys, paintKeys]) =>
			`      ${label.padEnd(width)}${paintKeys(keys.join(", "))}`,
	);
};

export const renderAppliedChanges = (
	changes: AppliedChange[],
	title: string,
	opts: { color: boolean },
): string => {
	if (changes.length === 0) return "";
	const paint = palette(opts.color);
	const lines: string[] = [paint.title(title)];

	const services = changes
		.filter((c) => c.kind === "service")
		.sort((a, b) => a.identifier.localeCompare(b.identifier));
	// The receipt records each successful API call, but they configure one Auth integration.
	const isAuthUpdate = (c: AppliedChange) =>
		c.identifier === "auth" && c.action === "update";
	const authUpdates = services.filter(isAuthUpdate);
	for (const service of services) {
		if (isAuthUpdate(service) && service !== authUpdates[0]) continue;
		const label = serviceLabel(service.identifier, service.details);
		const line =
			service.action === "create"
				? `+ ${label}`
				: service.action === "delete"
					? `- ${label}`
					: `~ ${label}`;
		lines.push(
			`  ${
				service.action === "create"
					? paint.added(line)
					: service.action === "delete"
						? paint.removed(line)
						: paint.arrow(line)
			}`,
		);
		if (service.action === "update") {
			const fields = isAuthUpdate(service)
				? authUpdates.flatMap(serviceFieldChanges)
				: serviceFieldChanges(service);
			lines.push(...renderFieldLines(fields, paint));
		}
		if (service.identifier.startsWith("function:")) {
			lines.push(...functionEnvLines(service, paint));
		}
	}

	const byBranch = new Map<string, FieldChange[]>();
	for (const change of changes.filter((c) => c.kind === "branch")) {
		const existing = byBranch.get(change.identifier) ?? [];
		byBranch.set(change.identifier, [
			...existing,
			...appliedBranchFields(change),
		]);
	}
	lines.push(...renderBranchGroups(byBranch, paint));

	return lines.join("\n");
};

const CUSTOM_DOMAIN_REASON = /^custom domain "([^"]+)"/;

const labeledConflictField = (conflict: ConflictReport): string => {
	if (conflict.field !== "customDomain") return conflict.field;
	const match = CUSTOM_DOMAIN_REASON.exec(conflict.reason);
	return match?.[1] !== undefined
		? `customDomain ${match[1]}`
		: conflict.field;
};

export const renderBranchSettingConflicts = (
	conflicts: ConflictReport[],
	opts: { color: boolean },
): string => {
	if (conflicts.length === 0) return "";
	const paint = palette(opts.color);

	const byBranch = new Map<string, FieldChange[]>();
	for (const conflict of conflicts) {
		const existing = byBranch.get(conflict.identifier) ?? [];
		byBranch.set(conflict.identifier, [
			...existing,
			...expandField(
				labeledConflictField(conflict),
				conflict.current,
				conflict.desired,
			),
		]);
	}

	const lines: string[] = [
		paint.title("Branch settings differ"),
		...renderBranchGroups(byBranch, paint),
	];
	return lines.join("\n");
};

export const renderCustomDomainFollowup = (
	result: {
		customDomains?: Array<{
			domain: string;
			slug: string;
			cnameTarget?: string;
		}>;
		warnings: string[];
	},
	opts: { color: boolean },
): string => {
	const paint = palette(opts.color);
	const lines: string[] = [];
	const cnames = (result.customDomains ?? []).filter(
		(d) => d.cnameTarget !== undefined && d.cnameTarget !== "",
	);
	if (cnames.length > 0) {
		lines.push(paint.title("Custom domains"));
		for (const d of cnames) {
			lines.push(`  CNAME ${d.domain} -> ${d.cnameTarget}`);
		}
		lines.push(
			"  Point each hostname at the CNAME target. Neon does not create DNS records.",
		);
	}
	if (result.warnings.length > 0) {
		if (lines.length > 0) lines.push("");
		lines.push(paint.title("Warnings"));
		for (const warning of result.warnings) {
			lines.push(`  ${warning}`);
		}
	}
	return lines.join("\n");
};
