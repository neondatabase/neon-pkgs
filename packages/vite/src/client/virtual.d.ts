declare module "virtual:neon/functions" {
	/** `/` is the origin of the page. */
	export const functions: Record<string, string>;
	/** The URL of `api` for a page on one of these origins. */
	export const apiByOrigin: Record<string, string>;
	/** The URL of `api` while a server renders a page. */
	export const apiOnServer: string | undefined;
}

declare module "virtual:neon/endpoints" {
	export const endpoints: Record<
		string,
		import("../lib/endpoints.js").Endpoint
	>;
	export const problem: string | undefined;
	/** False in a build, which leaves out the code for it. */
	export const checksFields: boolean;
}
