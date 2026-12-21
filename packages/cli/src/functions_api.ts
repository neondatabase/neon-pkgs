import { ContentType, pathSegment } from "./api.js";
import type { CommonProps } from "./types.js";

export type DeploymentStatus = "pending" | "building" | "completed" | "failed";

export type NeonFunctionDeployment = {
	id: number;
	status: DeploymentStatus;
	memory_mib: number;
	runtime: string;
	created_at: string;
	// Names of ALL env variables, secrets and config alike, sorted by the
	// server. `secrets` and `config` split the same names by class. Omitted
	// when empty.
	environment?: string[];
	// Names of the write-only secrets, sorted by the server. Values are never
	// returned by the API. Omitted when empty.
	secrets?: string[];
	// Config variables: name to value. Values are readable. Omitted when empty.
	config?: Record<string, string>;
	// Build failure reason; present only when status is 'failed'.
	error?: string;
};

export type NeonFunction = {
	id: string;
	slug: string;
	name: string;
	invocation_url: string;
	created_at: string;
	// The most recent deployment, any build status (may be building or
	// failed). Absent until the first deployment is created.
	current_deployment?: NeonFunctionDeployment;
	// The most recent deployment whose build succeeded; the one serving
	// invocations. A failed build never appears here.
	active_deployment?: NeonFunctionDeployment;
};

type ApiClient = CommonProps["apiClient"];

const functionsPath = (projectId: string, branchId: string) =>
	`/projects/${pathSegment("project_id", projectId)}/branches/${pathSegment(
		"branch_id",
		branchId,
	)}/functions`;

// The API returns `invocation_url` with a trailing slash, so `<url>/webhook`
// would reach the function as `//webhook`.
const withoutTrailingSlash = (fn: NeonFunction): NeonFunction => ({
	...fn,
	invocation_url: fn.invocation_url.replace(/\/+$/, ""),
});

export type ListFunctionsPage = {
	functions: NeonFunction[];
	// Cursor of the next page; absent on the last page and on servers
	// that do not paginate.
	next?: string;
};

export const listFunctions = async (
	apiClient: ApiClient,
	projectId: string,
	branchId: string,
	{ cursor, limit }: { cursor?: string; limit?: number } = {},
): Promise<ListFunctionsPage> => {
	const { data } = await apiClient.request<{
		functions: NeonFunction[];
		pagination?: { next?: string };
	}>({
		path: functionsPath(projectId, branchId),
		method: "GET",
		query: { cursor, limit },
		secure: true,
		format: "json",
	});
	return {
		functions: (data.functions ?? []).map(withoutTrailingSlash),
		next: data.pagination?.next,
	};
};

export const getFunction = async (
	apiClient: ApiClient,
	projectId: string,
	branchId: string,
	slug: string,
): Promise<NeonFunction> => {
	const { data } = await apiClient.request<{ function: NeonFunction }>({
		path: `${functionsPath(projectId, branchId)}/${pathSegment("slug", slug)}`,
		method: "GET",
		secure: true,
		format: "json",
	});
	return withoutTrailingSlash(data.function);
};

export const deleteFunction = async (
	apiClient: ApiClient,
	projectId: string,
	branchId: string,
	slug: string,
): Promise<void> => {
	await apiClient.request({
		path: `${functionsPath(projectId, branchId)}/${pathSegment("slug", slug)}`,
		method: "DELETE",
		secure: true,
	});
};

export type DeployParams = {
	zip: Uint8Array;
	runtime: string;
	environment?: string; // JSON-encoded string-to-string map: patch of the secret set
	config?: string; // JSON-encoded string-to-string map: patch of the config set
};

/**
 * The console reads a deploy's body for up to 5 minutes, then gives its call to
 * computeplatform up to 6. A 256 MiB archive needs about 7 Mbit/s to upload in 5 minutes.
 */
export const CONSOLE_DEPLOY_BUDGET_MS = (5 + 6) * 60_000;

/**
 * How long a deploy request may take: the console's {@link CONSOLE_DEPLOY_BUDGET_MS}, and a
 * minute more. The client's clock starts before the console's (connecting, and any proxy)
 * and the answer still has to travel back, so a deploy that used all of the console's
 * budget would otherwise be reported as timed out even when it was created. The CLI's
 * usual 60 s would cut off a 256 MiB upload the service still accepts on any link slower
 * than about 36 Mbit/s.
 */
export const DEPLOY_REQUEST_TIMEOUT_MS = CONSOLE_DEPLOY_BUDGET_MS + 60_000;

export const createDeployment = async (
	apiClient: ApiClient,
	projectId: string,
	branchId: string,
	slug: string,
	params: DeployParams,
): Promise<void> => {
	const form = new FormData();
	// TS 5.9 types `Uint8Array` as `Uint8Array<ArrayBufferLike>`, which is not
	// assignable to `BlobPart` (it wants an `ArrayBuffer`-backed view, not a
	// possibly-`SharedArrayBuffer` one). The bundle is always a plain
	// `Uint8Array` over a regular `ArrayBuffer`, so the cast is safe.
	form.append("zip", new Blob([params.zip as BlobPart]), "bundle.zip");
	form.append("runtime", params.runtime);
	if (params.environment) form.append("environment", params.environment);
	if (params.config) form.append("config", params.config);

	// The deploy POST returns an operation the CLI cannot poll; the body is
	// ignored. We only need the request to succeed.
	await apiClient.request({
		path: `${functionsPath(projectId, branchId)}/${pathSegment(
			"slug",
			slug,
		)}/deployments`,
		method: "POST",
		type: ContentType.FormData,
		body: form,
		secure: true,
		timeoutMs: DEPLOY_REQUEST_TIMEOUT_MS,
	});
};
