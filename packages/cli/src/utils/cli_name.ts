import { basename, relative } from "node:path";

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

/** A command to print, prefixed with a `cd` when it has to run in another directory. */
export const commandFrom = (dir: string, command: string): string => {
	const rel = relative(process.cwd(), dir);
	if (rel === "") return command;
	const target = rel.length <= dir.length ? rel : dir;
	return `cd ${quoteFlagValue(target)} && ${command}`;
};
