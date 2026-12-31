/** `value` as one argument of a command printed for the user to run in a POSIX shell. */
export const shellQuote = (value: string): string =>
	/^[\w@%+=:,./-]+$/.test(value)
		? value
		: `'${value.replace(/'/g, "'\\''")}'`;
