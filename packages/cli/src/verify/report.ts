export type CheckStatus = "ok" | "fail" | "inconclusive";

export type Check = {
	name: string;
	status: CheckStatus;
	/** What `blocked` does not say about why it failed or was inconclusive. */
	reason?: string;
	/** Every existing table whose writes a migration blocked, also below the limit. */
	blocked?: BlockedWrites[];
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
					// Postgres already quotes a name that needs it.
					`blocked writes to ${table.includes('"') ? table : `"${table}"`} for ${formatMs(blocked_ms)}`,
					oneLine(statement),
					...(prolonged_by === undefined
						? []
						: [
								`The lock was held while ${prolonged_by.migration === check.name ? "a later statement" : prolonged_by.migration} ran for ${formatMs(prolonged_by.ms)}:`,
								oneLine(prolonged_by.statement),
							]),
				]),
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
