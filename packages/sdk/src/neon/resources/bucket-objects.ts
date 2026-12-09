import {
	deleteProjectBranchBucketObject,
	deleteProjectBranchBucketObjectsByPrefix,
	getProjectBranchBucketObject,
	listProjectBranchBucketObjects,
	presignProjectBranchBucketObject,
} from "../../client/sdk.gen.js";
import type {
	BucketObjectsDeletePrefixResponse,
	BucketObjectsListResponse,
	ListProjectBranchBucketObjectsData,
	PresignRequest,
	PresignResponse,
} from "../../client/types.gen.js";
import type { CallOptions, RequestContext } from "../context.js";
import { bodyReadError, NeonAbortError, NeonClientError } from "../errors.js";
import { invalidParamsResult, validateParams } from "../params.js";
import type { NeonResult, Outcome } from "../result.js";

type ListQuery = Omit<
	NonNullable<ListProjectBranchBucketObjectsData["query"]>,
	"cursor"
>;

export type BucketObjectsListParams = {
	projectId: string;
	branchId: string;
	bucketName: string;
} & ListQuery & { cursor?: string };
export type BucketObjectsGetParams = {
	projectId: string;
	branchId: string;
	bucketName: string;
	objectKey: string;
};
export type BucketObjectsDeleteParams = BucketObjectsGetParams;
export type BucketObjectsDeleteByPrefixParams = {
	projectId: string;
	branchId: string;
	bucketName: string;
	prefix: string;
};
export type BucketObjectsPresignParams = BucketObjectsGetParams &
	PresignRequest;

/**
 * `body` with read failures as typed errors. The call's deadline is released once the
 * headers arrive, so the caller's `signal` is wired to the stream here instead.
 */
function downloadStream(
	body: ReadableStream<Uint8Array>,
	status: number,
	signal: AbortSignal | undefined,
): ReadableStream<Uint8Array> {
	const reader = body.getReader();
	let release = () => {};
	return new ReadableStream<Uint8Array>({
		start(controller) {
			if (!signal) return;
			const onAbort = () => {
				controller.error(
					new NeonAbortError(
						"The download was aborted by its signal.",
					),
				);
				// A body that already failed rejects the cancel with that failure; the
				// stream reports the abort instead.
				reader.cancel(signal.reason).catch(() => undefined);
			};
			if (signal.aborted) return onAbort();
			signal.addEventListener("abort", onAbort, { once: true });
			release = () => signal.removeEventListener("abort", onAbort);
		},
		async pull(controller) {
			let chunk: ReadableStreamReadResult<Uint8Array>;
			try {
				chunk = await reader.read();
			} catch (cause) {
				release();
				controller.error(bodyReadError(cause, status));
				return;
			}
			if (chunk.done) {
				release();
				controller.close();
			} else {
				controller.enqueue(chunk.value);
			}
		},
		cancel(reason) {
			release();
			return reader.cancel(reason);
		},
	});
}

/** Objects inside a branch bucket. */
export class BucketObjects<DThrow extends boolean> {
	readonly #ctx: RequestContext;

	constructor(ctx: RequestContext) {
		this.#ctx = ctx;
	}

	/** @apiCall GET /projects/{project_id}/branches/{branch_id}/buckets/{bucket_name}/objects */
	list(
		params: BucketObjectsListParams,
	): Promise<Outcome<BucketObjectsListResponse, DThrow>>;
	list<Throw extends boolean = DThrow>(
		params: BucketObjectsListParams,
		opts: CallOptions<Throw>,
	): Promise<Outcome<BucketObjectsListResponse, Throw>>;
	list(
		params: BucketObjectsListParams,
		opts?: CallOptions,
	): Promise<
		BucketObjectsListResponse | NeonResult<BucketObjectsListResponse>
	> {
		const invalid = validateParams(params, "storage.objects.list", {
			projectId: "string",
			branchId: "string",
			bucketName: "string",
		});
		if (invalid) {
			return invalidParamsResult<BucketObjectsListResponse>(
				invalid,
				this.#ctx.shouldThrow(opts),
			);
		}
		const { projectId, branchId, bucketName, ...query } = params;
		return this.#ctx.run(
			opts,
			(client, signal) =>
				listProjectBranchBucketObjects({
					client,
					path: {
						project_id: projectId,
						branch_id: branchId,
						bucket_name: bucketName,
					},
					query,
					throwOnError: false,
					signal,
				}),
			(data) => data,
		);
	}

	/**
	 * The object's bytes as a stream, resolved once the response headers arrive.
	 * `requestTimeoutMs` bounds the call until then; `signal` also cancels the stream.
	 * Reading rejects with a `NeonNetworkError` if the connection drops, or a
	 * `NeonAbortError` if `signal` fires.
	 *
	 * @apiCall GET /projects/{project_id}/branches/{branch_id}/buckets/{bucket_name}/objects/{object_key}/download
	 */
	get(
		params: BucketObjectsGetParams,
	): Promise<Outcome<ReadableStream<Uint8Array>, DThrow>>;
	get<Throw extends boolean = DThrow>(
		params: BucketObjectsGetParams,
		opts: CallOptions<Throw>,
	): Promise<Outcome<ReadableStream<Uint8Array>, Throw>>;
	get(
		params: BucketObjectsGetParams,
		opts?: CallOptions,
	): Promise<
		ReadableStream<Uint8Array> | NeonResult<ReadableStream<Uint8Array>>
	> {
		const invalid = validateParams(params, "storage.objects.get", {
			projectId: "string",
			branchId: "string",
			bucketName: "string",
			objectKey: "string",
		});
		if (invalid) {
			return invalidParamsResult<ReadableStream<Uint8Array>>(
				invalid,
				this.#ctx.shouldThrow(opts),
			);
		}
		const { projectId, branchId, bucketName, objectKey } = params;
		return this.#ctx.run(
			opts,
			async (client, signal) => {
				const result = await getProjectBranchBucketObject({
					client,
					path: {
						project_id: projectId,
						branch_id: branchId,
						bucket_name: bucketName,
						object_key: objectKey,
					},
					parseAs: "stream",
					throwOnError: false,
					signal,
				});
				if (result.error !== undefined) return result;
				const { response } = result;
				const body: unknown = result.data;
				if (!response || !(body instanceof ReadableStream)) {
					return {
						...result,
						data: undefined,
						error: new NeonClientError(
							`The response to the download of ${JSON.stringify(objectKey)} has no ReadableStream body to return.`,
						),
					};
				}
				return {
					...result,
					data: downloadStream(body, response.status, opts?.signal),
				};
			},
			(data) => data,
		);
	}

	/** @apiCall DELETE /projects/{project_id}/branches/{branch_id}/buckets/{bucket_name}/objects/{object_key} */
	delete(params: BucketObjectsDeleteParams): Promise<Outcome<void, DThrow>>;
	delete<Throw extends boolean = DThrow>(
		params: BucketObjectsDeleteParams,
		opts: CallOptions<Throw>,
	): Promise<Outcome<void, Throw>>;
	delete(
		params: BucketObjectsDeleteParams,
		opts?: CallOptions,
	): Promise<void | NeonResult<void>> {
		const invalid = validateParams(params, "storage.objects.delete", {
			projectId: "string",
			branchId: "string",
			bucketName: "string",
			objectKey: "string",
		});
		if (invalid) {
			return invalidParamsResult<void>(
				invalid,
				this.#ctx.shouldThrow(opts),
			);
		}
		const { projectId, branchId, bucketName, objectKey } = params;
		return this.#ctx.runVoid(opts, (client, signal) =>
			deleteProjectBranchBucketObject({
				client,
				path: {
					project_id: projectId,
					branch_id: branchId,
					bucket_name: bucketName,
					object_key: objectKey,
				},
				throwOnError: false,
				signal,
			}),
		);
	}

	/** @apiCall DELETE /projects/{project_id}/branches/{branch_id}/buckets/{bucket_name}/objects-by-prefix */
	deleteByPrefix(
		params: BucketObjectsDeleteByPrefixParams,
	): Promise<Outcome<BucketObjectsDeletePrefixResponse, DThrow>>;
	deleteByPrefix<Throw extends boolean = DThrow>(
		params: BucketObjectsDeleteByPrefixParams,
		opts: CallOptions<Throw>,
	): Promise<Outcome<BucketObjectsDeletePrefixResponse, Throw>>;
	deleteByPrefix(
		params: BucketObjectsDeleteByPrefixParams,
		opts?: CallOptions,
	): Promise<
		| BucketObjectsDeletePrefixResponse
		| NeonResult<BucketObjectsDeletePrefixResponse>
	> {
		const invalid = validateParams(
			params,
			"storage.objects.deleteByPrefix",
			{
				projectId: "string",
				branchId: "string",
				bucketName: "string",
				prefix: "string",
			},
		);
		if (invalid) {
			return invalidParamsResult<BucketObjectsDeletePrefixResponse>(
				invalid,
				this.#ctx.shouldThrow(opts),
			);
		}
		const { projectId, branchId, bucketName, prefix } = params;
		return this.#ctx.run(
			opts,
			(client, signal) =>
				deleteProjectBranchBucketObjectsByPrefix({
					client,
					path: {
						project_id: projectId,
						branch_id: branchId,
						bucket_name: bucketName,
					},
					query: { prefix },
					throwOnError: false,
					signal,
				}),
			(data) => data,
		);
	}

	/** @apiCall POST /projects/{project_id}/branches/{branch_id}/buckets/{bucket_name}/objects/{object_key}/presign */
	presign(
		params: BucketObjectsPresignParams,
	): Promise<Outcome<PresignResponse, DThrow>>;
	presign<Throw extends boolean = DThrow>(
		params: BucketObjectsPresignParams,
		opts: CallOptions<Throw>,
	): Promise<Outcome<PresignResponse, Throw>>;
	presign(
		params: BucketObjectsPresignParams,
		opts?: CallOptions,
	): Promise<PresignResponse | NeonResult<PresignResponse>> {
		const invalid = validateParams(params, "storage.objects.presign", {
			projectId: "string",
			branchId: "string",
			bucketName: "string",
			objectKey: "string",
		});
		if (invalid) {
			return invalidParamsResult<PresignResponse>(
				invalid,
				this.#ctx.shouldThrow(opts),
			);
		}
		const { projectId, branchId, bucketName, objectKey, ...input } = params;
		return this.#ctx.run(
			opts,
			(client, signal) =>
				presignProjectBranchBucketObject({
					client,
					path: {
						project_id: projectId,
						branch_id: branchId,
						bucket_name: bucketName,
						object_key: objectKey,
					},
					body: input,
					throwOnError: false,
					signal,
				}),
			(data) => data,
		);
	}
}
