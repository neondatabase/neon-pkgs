/** A helper could not measure what it promises, so the check neither passed nor failed. */
export class InconclusiveError extends Error {
	override readonly name = "InconclusiveError";
}
