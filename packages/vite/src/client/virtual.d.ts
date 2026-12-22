declare module "virtual:neon/functions" {
	/** `/` is the origin of the page. `null` is a URL that the build did not know. */
	export const functions: Record<string, string | null>;
}

declare module "virtual:neon/endpoints" {
	export const endpoints: Record<
		string,
		import("../lib/endpoints.js").Endpoint
	>;
	export const problem: string | undefined;
}
