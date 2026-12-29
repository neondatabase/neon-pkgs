/** Which fields a value in JSON has. A number is the index of another shape in the list. */
export type Shape =
	/** Anything, also a record and a struct that takes further fields. */
	| "any"
	/** Neither an object nor a list. */
	| "value"
	| { fields: Record<string, number> }
	| { items: number[]; rest: number[] }
	| { anyOf: number[] };

/**
 * Returns the path of the first field in `payload` that `shapes[0]` has no place for, such as
 * `["changes", "priority"]`. The API drops such a field. A value of another type than the shape
 * is left to the API, which refuses it.
 */
export function findUnknownField(
	payload: unknown,
	shapes: Shape[],
): (string | number)[] | undefined {
	/** The alternatives of a union, each once. */
	const membersOf = (indexes: number[], members = new Set<Shape>()) => {
		for (const index of indexes) {
			const shape = shapes[index] ?? "any";
			if (hasKey(shape, "anyOf")) membersOf(shape.anyOf, members);
			else members.add(shape);
		}
		return members;
	};

	const find = (
		value: unknown,
		indexes: number[],
	): (string | number)[] | undefined => {
		if (typeof value !== "object" || value === null) return;
		const members = [...membersOf(indexes)];
		if (members.includes("any")) return;
		if (Array.isArray(value)) {
			const lists = members.filter((shape) => hasKey(shape, "items"));
			for (const [key, item] of value.entries()) {
				const found = find(
					item,
					lists.flatMap(({ items, rest }) => items[key] ?? rest),
				);
				if (found) return [key, ...found];
			}
			return;
		}
		const structs = members.filter((shape) => hasKey(shape, "fields"));
		if (structs.length === 0) return;
		for (const [key, item] of Object.entries(value)) {
			const places = structs.flatMap(({ fields }) =>
				Object.hasOwn(fields, key) ? (fields[key] ?? []) : [],
			);
			if (places.length === 0) return [key];
			const found = find(item, places);
			if (found) return [key, ...found];
		}
	};
	return find(payload, [0]);
}

const hasKey = <Key extends string>(
	shape: Shape,
	key: Key,
): shape is Extract<Shape, Record<Key, unknown>> =>
	typeof shape === "object" && key in shape;
