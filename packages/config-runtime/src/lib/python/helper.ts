import { ErrorCode, PlatformError } from "@neon/config";
import { PYTHON_HELPER_SOURCE } from "./helper-source.js";
import { runCommand } from "./run-command.js";

/** What the helper answers: a result, or a failure it describes as data. */
export type HelperResponse<T> =
	| { ok: T }
	| { error: { kind: string } & Record<string, unknown> };

/**
 * Run one command of the Python helper on `python`, with the request as JSON on stdin.
 *
 * `-I` (isolated mode) keeps the developer's `PYTHON*` variables, user site-packages and the
 * current directory out of the helper's interpreter, so it behaves the same on every machine.
 * `-X utf8` makes stdin and stdout UTF-8, as the request is written: `-I` also ignores
 * `PYTHONUTF8`, and on Windows a pipe otherwise uses the ANSI code page, which garbles
 * paths with non-ASCII characters.
 */
export async function runPythonHelper<T>(
	python: string,
	request: { command: string } & Record<string, unknown>,
): Promise<HelperResponse<T>> {
	const { code, stdout, stderr } = await runCommand(
		python,
		["-I", "-X", "utf8", "-c", PYTHON_HELPER_SOURCE],
		{ input: JSON.stringify(request) },
	).catch((cause: Error) => {
		throw new PlatformError(
			ErrorCode.InternalError,
			`Couldn't run the Python interpreter at ${python}: ${cause.message}`,
			{ cause },
		);
	});
	if (code !== 0) {
		throw new PlatformError(
			ErrorCode.InternalError,
			`The CLI's Python helper (${request.command}) failed with exit code ${code}.\n${stderr.trim()}`,
		);
	}
	try {
		return JSON.parse(stdout) as HelperResponse<T>;
	} catch (cause) {
		throw new PlatformError(
			ErrorCode.InternalError,
			`The CLI's Python helper (${request.command}) wrote output that isn't JSON: ${stdout.slice(0, 200)}`,
			{ cause },
		);
	}
}
