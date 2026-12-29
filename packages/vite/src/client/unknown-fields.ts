/**
 * Refuses a value with a field that the endpoint doesn't take. TypeScript does that itself only
 * for a literal, and the API drops such a field without an error. A field that the value can lack
 * is allowed, such as one in the changes of a row. The development server checks its value.
 *
 * In a generic function, TypeScript can't decide yet and checks the value against both outcomes.
 * `undecided` makes the second one accept it there. Otherwise its key is `never`.
 */
export type KnownFields<Given, Taken> = [UnknownField<Given, Taken>] extends [
	never,
]
	? unknown
	: // As text, so that an error shows the names and not how they were found.
			| NotTakenByTheEndpoint<UnknownField<Given, Taken>>
			| { undecided: unknown }[[UnknownField<Given, Taken>] extends [
					never,
			  ]
					? "undecided"
					: never];

/** No value has this type. An error shows its name, the fields and what to do. */
interface NotTakenByTheEndpoint<Fields> {
	readonly "Add the fields to the endpoint, or leave them out": [
		Fields,
		never,
	];
}

/**
 * The names of the fields that are certainly in `Given` and that `Taken` doesn't have. It looks
 * eight levels deep, because a type can contain itself.
 */
export type UnknownField<
	Given,
	Taken,
	Level extends readonly unknown[] = [],
> = Level["length"] extends 8
	? never
	: unknown extends Given | Taken
		? never
		: [Extract<Taken, object>] extends [never]
			? never
			: [Extract<Given, object>] extends [readonly (infer Item)[]]
				? UnknownField<Item, ItemOf<Taken>, [...Level, 0]>
				: UnknownKey<Extract<Given, object>, Taken, Level>;

/**
 * Of a union, only the fields that all its members have are certain. This is a conditional type
 * because an error then shows the names. It would show an indexed one by its alias.
 */
type UnknownKey<Given, Taken, Level extends readonly unknown[]> = [
	Given,
] extends [object]
	? {
			[K in keyof Given & (string | number)]-?: IsSent<
				Given,
				K
			> extends true
				? `${K}` extends KeyOf<Taken>
					? UnknownField<
							Given[K],
							ValueOf<Taken, `${K}`>,
							[...Level, 0]
						>
					: K
				: never;
		}[keyof Given & (string | number)]
	: never;

/** JSON leaves out a method, and a field that can be missing is not certain. */
type IsSent<Given, K extends keyof Given> =
	Record<never, never> extends Pick<Given, K>
		? false
		: Given[K] extends ((...args: never) => unknown) | undefined
			? false
			: true;

type ItemOf<T> = T extends readonly (infer Item)[] ? Item : never;
type KeyOf<T> = T extends object ? `${keyof T & (string | number)}` : never;
type ValueOf<T, Key extends string> = T extends object
	? {
			[K in keyof T & (string | number) as `${K}`]: T[K];
		} extends infer Fields
		? Key extends keyof Fields
			? Fields[Key]
			: never
		: never
	: never;
