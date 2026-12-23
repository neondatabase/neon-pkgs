import type { BreakingChange } from "@neon/verify";
import { quoteFlagValue } from "../utils/cli_name.js";

export type CheckStatus = "ok" | "fail" | "inconclusive";

export type Check = {
	name: string;
	status: CheckStatus;
	/** What the lists below do not say about why it failed or was inconclusive, and what to do. */
	reason?: string;
	/** Every existing table whose writes a migration blocked, also below the limit. */
	blocked?: BlockedWrites[];
	/** What the version that is deployed can't use after the migration. */
	breaking?: BreakingChange[];
	/** The user passed --accept-breaking for this migration, so `breaking` does not fail it. */
	breaking_accepted?: true;
};

type BlockedWrites = {
	table: string;
	/** The statement that took the lock. */
	statement: string;
	blocked_ms: number;
	/** The slowest statement that ran while the lock was held, when that made it last. */
	prolonged_by?: { migration: string; statement: string; ms: number };
};

export type Report = { status: CheckStatus; checks: Check[] };

export const reportOf = (checks: Check[]): Report => ({
	status: checks.some(({ status }) => status === "fail")
		? "fail"
		: checks.some(({ status }) => status === "inconclusive")
			? "inconclusive"
			: "ok",
	checks,
});

export const EXIT_CODES: Record<CheckStatus, number> = {
	ok: 0,
	fail: 1,
	inconclusive: 2,
};

const STATEMENT_WIDTH = 100;

const oneLine = (statement: string): string => {
	const text = statement.replace(/\s+/g, " ").trim();
	return text.length > STATEMENT_WIDTH
		? `${text.slice(0, STATEMENT_WIDTH - 1)}…`
		: text;
};

export const formatMs = (ms: number): string =>
	ms < 1000
		? `${ms} ms`
		: `${Number((ms / 1000).toFixed(ms < 10_000 ? 1 : 0))} s`;

/** Postgres already quotes a name that needs it. */
const quoted = (name: string): string =>
	name.includes('"') ? name : `"${name}"`;

const formatChange = (change: BreakingChange): string => {
	const object =
		change.column === undefined
			? `table ${quoted(change.table)}`
			: `column ${quoted(change.column)} of ${quoted(change.table)}`;
	switch (change.change) {
		case "removed":
			return `removes ${object}`;
		case "renamed":
			return `renames ${object} to ${quoted(change.to)}`;
		case "retyped":
			return `changes the type of ${object} from ${change.from} to ${change.to}`;
		case "required":
			return `requires ${object}, which has no default`;
	}
};

const REPLACE =
	"add the new one and write both, copy the old values and read the new one, stop writing the old one, then drop it.";

const STEPS: Record<BreakingChange["change"], string> = {
	removed:
		"Remove in steps: deploy code that no longer uses it, then drop it in a later migration.",
	renamed: `Rename in steps, with a deploy after each: ${REPLACE}`,
	retyped: `Change a type in steps, with a deploy after each: ${REPLACE}`,
	required:
		"Require a column in steps: add it as optional or with a default, deploy code that sets it, fill the empty rows, then require it in a later migration.",
};

/** Why breaking changes fail a migration, and the way out. */
export const breakingReason = (
	migration: string,
	breaking: readonly BreakingChange[],
): string =>
	[
		"The deployed version may still read or write the old schema.",
		...new Set(breaking.map(({ change }) => STEPS[change])),
		...(breaking.some(({ change }) => change !== "required")
			? [
					"Make a required column optional before you deploy code that stops writing it.",
				]
			: []),
		`If the deployed version already works with this change, pass --accept-breaking=${quoteFlagValue(migration)}`,
	].join("\n");

export const formatChecks = (
	checks: readonly Check[],
	maxBlockedMs: number,
): string => {
	const label = ({ status }: Check) => (status === "fail" ? "FAIL" : status);
	const nameWidth = Math.max(...checks.map(({ name }) => name.length));
	const statusWidth = Math.max(...checks.map((check) => label(check).length));
	const lines = checks.flatMap((check) => {
		const details = [
			...(check.blocked ?? [])
				.filter(({ blocked_ms }) => blocked_ms > maxBlockedMs)
				.flatMap(({ table, statement, blocked_ms, prolonged_by }) => [
					`blocked writes to ${quoted(table)} for ${formatMs(blocked_ms)}`,
					oneLine(statement),
					...(prolonged_by === undefined
						? []
						: [
								`The lock was held while ${prolonged_by.migration === check.name ? "a later statement" : prolonged_by.migration} ran for ${formatMs(prolonged_by.ms)}:`,
								oneLine(prolonged_by.statement),
							]),
				]),
			...(check.breaking ?? []).map(
				(change) =>
					`${formatChange(change)}${check.breaking_accepted ? " (accepted)" : ""}`,
			),
			...(check.reason === undefined ? [] : check.reason.split("\n")),
		];
		const start = `${check.name.padEnd(nameWidth)}  ${label(check).padEnd(statusWidth)}`;
		return [
			`${start}  ${details[0] ?? ""}`.trimEnd(),
			...details
				.slice(1)
				.map((detail) => `${" ".repeat(start.length)}  ${detail}`),
		];
	});
	return `${lines.join("\n")}\n`;
};
