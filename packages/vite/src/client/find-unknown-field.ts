/** The parts of a JSON Schema that say which fields a value has. */
export interface JsonSchema {
	$ref?: string;
	allOf?: JsonSchema[];
	anyOf?: JsonSchema[];
	items?: JsonSchema | boolean;
	patternProperties?: Record<string, JsonSchema>;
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
	/** The alternatives of a union, without references. */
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
		const type = Array.isArray(value) ? "array" : "object";
		const members = schemas
			.flatMap(membersOf)
			.filter((member) => (member.type ?? type) === type);
		for (const [name, item] of Object.entries(value)) {
			const key = type === "array" ? Number(name) : name;
			const places = members.map((member) => placeOf(member, key));
			// One of the alternatives takes any value here.
			if (places.includes("any")) continue;
			const known = places.filter((place) => typeof place === "object");
			if (type === "object" && members.length > 0 && known.length === 0)
				return [key];
			const found = find(item, known);
			if (found) return [key, ...found];
		}
	};
	return find(payload, [schema]);
}

/** The schema of a field or an item, `any` when the schema doesn't limit it, or nothing. */
function placeOf(
	schema: JsonSchema,
	key: string | number,
): JsonSchema | "any" | undefined {
	if (typeof key === "number") {
		const item = schema.prefixItems?.[key] ?? schema.items ?? "any";
		return typeof item === "object" ? item : "any";
	}
	const { properties } = schema;
	if (properties && Object.hasOwn(properties, key)) return properties[key];
	return takesOtherFields(schema) ? "any" : undefined;
}

/** Everything but a plain struct does. */
const takesOtherFields = ({
	additionalProperties,
	allOf = [],
	patternProperties,
	properties,
}: JsonSchema): boolean =>
	!properties ||
	typeof additionalProperties === "object" ||
	patternProperties !== undefined ||
	allOf.length > 0;
