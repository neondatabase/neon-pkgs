/** The parts of a JSON Schema that say which fields a value has. */
export interface JsonSchema {
	$ref?: string;
	allOf?: JsonSchema[];
	anyOf?: JsonSchema[];
	items?: JsonSchema;
	prefixItems?: JsonSchema[];
	properties?: Record<string, JsonSchema>;
	/** `true` for a struct, although Effect drops other fields, and a schema for a record. */
	additionalProperties?: JsonSchema | boolean;
	type?: string;
}

export interface PayloadSchema {
	schema: JsonSchema;
	definitions: Record<string, JsonSchema>;
}

/**
 * Returns the path of the first field in `payload` that the schema has no place for, such as
 * `["changes", "priority"]`. The API drops such a field. A value of another type than the schema
 * says is left to the API, which refuses it.
 */
export function findUnknownField(
	payload: unknown,
	{ schema, definitions }: PayloadSchema,
): (string | number)[] | undefined {
	const membersOf = ({ $ref, anyOf, ...rest }: JsonSchema): JsonSchema[] => {
		const target = $ref && definitions[$ref.replace("#/$defs/", "")];
		if (target) return membersOf(target);
		return anyOf ? anyOf.flatMap(membersOf) : [rest];
	};

	const find = (
		value: unknown,
		schemas: JsonSchema[],
	): (string | number)[] | undefined => {
		if (typeof value !== "object" || value === null) return;
		const members = schemas.flatMap(membersOf);
		const placesOf = (key: string | number) =>
			typeof key === "number"
				? members.flatMap((member) => {
						return member.prefixItems?.[key] ?? member.items ?? [];
					})
				: members.flatMap(({ properties = {} }) =>
						Object.hasOwn(properties, key)
							? (properties[key] ?? [])
							: [],
					);
		const isList = Array.isArray(value);
		const hasFields = members.some(({ properties }) => properties);
		if (!isList && (!hasFields || members.some(takesAnyField))) return;

		for (const [name, item] of Object.entries(value)) {
			const key = isList ? Number(name) : name;
			const places = placesOf(key);
			if (!isList && places.length === 0) return [key];
			const found = find(item, places);
			if (found) return [key, ...found];
		}
	};
	return find(payload, [schema]);
}

const takesAnyField = (schema: JsonSchema): boolean =>
	schema.type === undefined ||
	typeof schema.additionalProperties === "object" ||
	schema.allOf?.some(takesAnyField) === true;
