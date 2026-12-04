import { encodeBlob } from "./binary.js";
import type { JsonSafe, NeonToolResult } from "./operation.js";

type Holder = Record<string, unknown> | unknown[];

// Assigning a "__proto__" key sets the prototype instead of adding the key, and a SQL
// column can carry that name.
const setOwn = (holder: Holder, key: string | number, value: unknown) => {
	if (key === "__proto__") {
		Object.defineProperty(holder, key, {
			value,
			enumerable: true,
			writable: true,
			configurable: true,
		});
	} else {
		Reflect.set(holder, key, value);
	}
};

/**
 * Converts synchronously, so a large result costs no Promise per value. Only a Blob is
 * read asynchronously: its encoding lands at `holder[key]` once `pending` settles.
 */
const convert = (
	value: unknown,
	pending: Promise<void>[],
	holder: Holder,
	key: string | number,
): unknown => {
	if (value === undefined || value === null) {
		return null;
	}
	if (typeof value === "bigint") {
		return value.toString();
	}
	if (
		typeof value === "string" ||
		typeof value === "boolean" ||
		typeof value === "number"
	) {
		return value;
	}
	if (value instanceof Blob) {
		pending.push(
			encodeBlob(value).then((encoded) => setOwn(holder, key, encoded)),
		);
		return null;
	}
	if (value instanceof Date) {
		return value.toISOString();
	}
	if (Array.isArray(value)) {
		const items: unknown[] = new Array(value.length);
		for (let index = 0; index < value.length; index += 1) {
			items[index] = convert(value[index], pending, items, index);
		}
		return items;
	}
	// Matches JSON.stringify, so a Buffer (a Postgres bytea value) becomes { type: "Buffer", data: [...] }.
	if (
		typeof value === "object" &&
		"toJSON" in value &&
		typeof value.toJSON === "function"
	) {
		return convert(value.toJSON(), pending, holder, key);
	}
	if (typeof value === "object") {
		const entries: Record<string, unknown> = {};
		for (const [entryKey, child] of Object.entries(value)) {
			setOwn(
				entries,
				entryKey,
				convert(child, pending, entries, entryKey),
			);
		}
		return entries;
	}
	throw new TypeError(`Unsupported tool result value: ${typeof value}`);
};

function toJsonSafe<Value>(value: Value): Promise<JsonSafe<Value>>;
async function toJsonSafe(value: unknown): Promise<unknown> {
	const pending: Promise<void>[] = [];
	const root: Record<string, unknown> = {};
	try {
		root.value = convert(value, pending, root, "value");
	} catch (error) {
		// A Blob read queued before the throw would otherwise reject unhandled.
		await Promise.allSettled(pending);
		throw error;
	}
	await Promise.all(pending);
	return root.value;
}

export const toToolResult = async <Value>(
	value: Value,
): Promise<NeonToolResult<JsonSafe<Value>>> => ({
	data: await toJsonSafe(value),
});
