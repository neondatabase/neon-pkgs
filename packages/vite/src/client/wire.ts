/**
 * The JSON form of an encoded Effect schema type: a `Date` is an ISO string, a `bigint` a
 * decimal string, bytes are base64 and `undefined` is `null`. An optional key stays optional.
 */
export type Wire<T> = unknown extends T
	? T
	: T extends string | number | boolean | null
		? T
		: T extends undefined
			? null
			: T extends bigint | Date | URL | Uint8Array | DateTime
				? string
				: T extends ReadonlyMap<infer K, infer V>
					? [Wire<K>, Wire<V>][]
					: T extends ReadonlySet<infer V>
						? Wire<V>[]
						: {
								[K in keyof T]: Record<
									never,
									never
								> extends Pick<T, K>
									? Wire<Exclude<T[K], undefined>>
									: Wire<T[K]>;
							};

/** Every Effect `DateTime`. Spelled out so these types do not import Effect. */
interface DateTime {
	readonly "~effect/DateTime": "~effect/DateTime";
}
