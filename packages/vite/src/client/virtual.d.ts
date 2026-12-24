declare module "virtual:neon/functions" {
	/** `/` is the origin of the page. */
	export const functions: Record<string, string>;
}

declare module "virtual:neon/endpoints" {
	export const endpoints: Record<
		string,
		import("../lib/endpoints.js").Endpoint
	>;
	export const problem: string | undefined;
}
