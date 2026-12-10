import { basename } from "node:path";

/** Command hints must use the invoked binary so users can run them verbatim. */
export const getCliName = (): string =>
	basename(process.argv[1] ?? "") === "neonctl" ? "neonctl" : "neon";

export const quoteFlagValue = (value: string): string => {
	if (/^[A-Za-z0-9_./:@-]+$/.test(value)) {
		return value;
	}
	return `'${value.replace(/'/g, `'\\''`)}'`;
};

export type FlagPairs = [string, string | undefined][];

/** A runnable command line; flags whose value is undefined are left out. */
export const commandLine = (command: string, pairs: FlagPairs): string =>
	[
		`${getCliName()} ${command}`,
		...pairs.flatMap(([flag, value]) =>
			value === undefined ? [] : [`${flag} ${quoteFlagValue(value)}`],
		),
	].join(" ");
