/**
 * Refuses the fields of `Given` that `Taken` doesn't have. TypeScript does that itself only for a
 * literal, and the API drops such a field without an error. A field that `Given` can lack is
 * allowed, such as one in the changes of a row. The development server checks its value.
 */
export type UnknownFields<Given, Taken> = unknown extends Taken
	? unknown
	: Given extends readonly (infer Item)[]
		? Taken extends readonly (infer TakenItem)[]
			? readonly UnknownFields<Item, TakenItem>[]
			: unknown
		: Given extends object
			? {
					[K in keyof Given]: K extends KeyOf<Taken>
						? UnknownFields<Given[K], ValueOf<Taken, K>>
						: Record<never, never> extends Pick<Given, K>
							? unknown
							: NotTakenByTheEndpoint<K>;
				}
			: unknown;

/** No value has this type. An error shows its name and the field. */
interface NotTakenByTheEndpoint<Field> {
	readonly "~field": Field;
	readonly "~never": never;
}

type KeyOf<T> = T extends unknown ? keyof T : never;
type ValueOf<T, K> = T extends unknown
	? K extends keyof T
		? T[K]
		: never
	: never;
