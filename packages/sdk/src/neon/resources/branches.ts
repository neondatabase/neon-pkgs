import {
	createProjectBranch,
	deleteProjectBranch,
	finalizeRestoreBranch,
	getProjectBranch,
	getProjectBranchSchemaComparison,
	listProjectBranches,
	restoreProjectBranch,
	setDefaultProjectBranch,
	updateProjectBranch,
} from "../../client/sdk.gen.js";
import type {
	Branch,
	BranchCreateRequest,
	BranchSchemaCompareResponse,
	BranchUpdateRequest,
	DeleteProjectBranchResponse,
	Endpoint,
	ListProjectBranchesData,
} from "../../client/types.gen.js";
import { withConnectionString } from "../connection.js";
import type { CallOptions, RequestContext } from "../context.js";
import {
	NeonAbortError,
	NeonApiError,
	NeonClientError,
	type NeonErrorUnion,
	NeonNotFoundError,
	NeonOperationError,
} from "../errors.js";
import { type Paginated, paginate } from "../paginate.js";
import {
	invalidParamsResult,
	validateCallOptions,
	validateParams,
} from "../params.js";
import { err, finalize, type NeonResult, type Outcome, ok } from "../result.js";

type ListQuery = Omit<NonNullable<ListProjectBranchesData["query"]>, "cursor">;
type BranchFields = NonNullable<BranchCreateRequest["branch"]>;
type UpdateInput = BranchUpdateRequest["branch"];

export interface ComputeSettings {
	minCu?: number;
	maxCu?: number;
	suspendTimeoutSeconds?: number;
}

type CreateInputBase = BranchFields & {
	compute?: ComputeSettings;
};

export type CreateInput =
	| (CreateInputBase & { noCompute?: false })
	| (BranchFields & { noCompute: true; compute?: never });

export interface CreateAndConnectInput {
	name?: string;
	/** Parent branch id. Defaults to the project's default branch. */
	parentId?: string;
	compute?: ComputeSettings;
}

/** A branch with its read-write endpoint and a ready-to-use connection string. */
export interface BranchConnection {
	branch: Branch;
	endpoint: Endpoint;
	connectionString: string;
}

const NO_COMPUTE_WITH_COMPUTE = "Pass compute settings or noCompute, not both.";

/**
 * `BRANCHING_IS_NOT_ALLOWED` covers more than one rule, so the message decides
 * whether the parent's expiration date is the cause.
 */
const EXPIRING_PARENT_MESSAGE = /expiration date cannot have child branches/i;

function explainExpiringParent(
	error: NeonErrorUnion,
	parentId: string | undefined,
): NeonErrorUnion {
	if (
		parentId === undefined ||
		error.kind !== "api" ||
		error.code !== "BRANCHING_IS_NOT_ALLOWED" ||
		!EXPIRING_PARENT_MESSAGE.test(error.message)
	)
		return error;
	return new NeonApiError(
		`Cannot branch from ${parentId} because it has an expiration date. Create the branch from a parent without one, or remove the expiration from ${parentId} (update it with expires_at: null) and retry. Removing it keeps ${parentId} until someone deletes it, so get the user's agreement first. (API error: "${error.message}")`,
		{
			status: error.status,
			code: error.code,
			requestId: error.requestId,
			cfRay: error.cfRay,
			response: error.response,
			body: error.body,
		},
	);
}

const readWriteEndpoint = (compute?: ComputeSettings) => ({
	type: "read_write" as const,
	autoscaling_limit_min_cu: compute?.minCu,
	autoscaling_limit_max_cu: compute?.maxCu,
	suspend_timeout_seconds: compute?.suspendTimeoutSeconds,
});

/**
 * Neon answers 204 with no body and no Content-Type, which the generated client hands
 * over as `null` (or `{}` when a JSON Content-Type is set).
 */
const deletedBranch = (
	data: DeleteProjectBranchResponse | null | undefined,
): Branch | null => (data && "branch" in data ? data.branch : null);

export interface ResetFromParentInput {
	/** Required when the branch has children so they can move to the preserved branch. */
	preserveUnderName?: string;
}

export interface CompareSchemaInput {
	databaseName: string;
	baseBranchId?: string;
	lsn?: string;
	timestamp?: string;
	baseLsn?: string;
	baseTimestamp?: string;
}

export type BranchListParams = ListQuery & { projectId: string };
export interface BranchGetParams {
	projectId: string;
	branchId: string;
}
export type BranchCreateParams = CreateInput & { projectId: string };
export type BranchUpdateParams = UpdateInput & {
	projectId: string;
	branchId: string;
};
export interface BranchDeleteParams {
	projectId: string;
	branchId: string;
}
export type BranchCreateAndConnectParams = CreateAndConnectInput & {
	projectId: string;
	/** Return a pooled connection string (default `true`). */
	pooled?: boolean;
};
export interface BranchGetDefaultParams {
	projectId: string;
}
export interface BranchSetDefaultParams {
	projectId: string;
	branchId: string;
}
export type BranchResetFromParentParams = ResetFromParentInput & {
	projectId: string;
	branchId: string;
};
export type BranchCompareSchemaParams = CompareSchemaInput & {
	projectId: string;
	branchId: string;
};
export interface BranchFinalizeRestoreParams {
	projectId: string;
	branchId: string;
	name?: string;
}

export class Branches<DThrow extends boolean> {
	readonly #ctx: RequestContext;

	constructor(ctx: RequestContext) {
		this.#ctx = ctx;
	}

	/** @apiCall GET /projects/{project_id}/branches (cursor-paginated) */
	list(params: BranchListParams): Paginated<Branch, DThrow>;
	list<Throw extends boolean = DThrow>(
		params: BranchListParams,
		opts: CallOptions<Throw>,
	): Paginated<Branch, Throw>;
	list(
		params: BranchListParams,
		opts?: CallOptions,
	): Paginated<Branch, boolean> {
		const error =
			validateParams(params, "branches.list", {
				projectId: "string",
			}) ?? validateCallOptions(opts);
		const { projectId, ...query } = error
			? ({} as BranchListParams)
			: params;
		return paginate(
			async (cursor, signal) => {
				if (error) throw error;
				return listProjectBranches({
					client: this.#ctx.client,
					path: { project_id: projectId },
					query: { ...query, cursor },
					throwOnError: false,
					signal,
				});
			},
			(data) => ({
				items: data?.branches ?? [],
				cursor: data?.pagination?.next,
			}),
			() => this.#ctx.deadlineFor(opts),
			this.#ctx.shouldThrow(opts),
			this.#ctx.client,
			this.#ctx.defaults.retries,
		);
	}

	/** @apiCall GET /projects/{project_id}/branches/{branch_id} */
	get(params: BranchGetParams): Promise<Outcome<Branch, DThrow>>;
	get<Throw extends boolean = DThrow>(
		params: BranchGetParams,
		opts: CallOptions<Throw>,
	): Promise<Outcome<Branch, Throw>>;
	get(
		params: BranchGetParams,
		opts?: CallOptions,
	): Promise<Branch | NeonResult<Branch>> {
		const error = validateParams(params, "branches.get", {
			projectId: "string",
			branchId: "string",
		});
		if (error)
			return invalidParamsResult<Branch>(
				error,
				this.#ctx.shouldThrow(opts),
			);
		const { projectId, branchId } = params;
		return this.#ctx.run(
			opts,
			(client, signal) =>
				getProjectBranch({
					client,
					path: { project_id: projectId, branch_id: branchId },
					throwOnError: false,
					signal,
				}),
			(data) => data.branch,
		);
	}

	/**
	 * This method retains its branch-only result even when it provisions compute;
	 * use {@link Branches.createAndConnect} or `postgres.connectionString` when a
	 * connection string is needed.
	 *
	 * Readiness polling stays on for `noCompute` branches because a
	 * compute-less branch still has provisioning operations.
	 */
	create(params: BranchCreateParams): Promise<Outcome<Branch, DThrow>>;
	create<Throw extends boolean = DThrow>(
		params: BranchCreateParams,
		opts: CallOptions<Throw>,
	): Promise<Outcome<Branch, Throw>>;
	async create(
		params: BranchCreateParams,
		opts?: CallOptions,
	): Promise<Branch | NeonResult<Branch>> {
		const paramsError = validateParams(params, "branches.create", {
			projectId: "string",
		});
		if (paramsError)
			return invalidParamsResult<Branch>(
				paramsError,
				this.#ctx.shouldThrow(opts),
			);
		const { projectId, ...input } = params;
		const shouldThrow =
			opts?.throwOnError ?? this.#ctx.defaults.throwOnError;
		const parsed = parseCreateInput(input);
		if (parsed.error) {
			return finalize(err<Branch>(parsed.error), shouldThrow);
		}
		const result = await this.#ctx.execute(
			{
				...opts,
				waitForReadiness: this.#ctx.resolveWait(opts, true),
			},
			(client, signal) =>
				createProjectBranch({
					client,
					path: { project_id: projectId },
					body: {
						branch: parsed.branch,
						...(parsed.noCompute
							? {}
							: {
									endpoints: [
										readWriteEndpoint(parsed.compute),
									],
								}),
					},
					throwOnError: false,
					signal,
				}),
			(data) => data.branch,
		);
		return finalize(
			result.error
				? err<Branch>(
						explainExpiringParent(
							result.error,
							parsed.branch.parent_id,
						),
					)
				: result,
			shouldThrow,
		);
	}

	/** @apiCall PATCH /projects/{project_id}/branches/{branch_id} */
	update(params: BranchUpdateParams): Promise<Outcome<Branch, DThrow>>;
	update<Throw extends boolean = DThrow>(
		params: BranchUpdateParams,
		opts: CallOptions<Throw>,
	): Promise<Outcome<Branch, Throw>>;
	update(
		params: BranchUpdateParams,
		opts?: CallOptions,
	): Promise<Branch | NeonResult<Branch>> {
		const error = validateParams(params, "branches.update", {
			projectId: "string",
			branchId: "string",
		});
		if (error)
			return invalidParamsResult<Branch>(
				error,
				this.#ctx.shouldThrow(opts),
			);
		const { projectId, branchId, ...input } = params;
		return this.#ctx.run(
			opts,
			(client, signal) =>
				updateProjectBranch({
					client,
					path: { project_id: projectId, branch_id: branchId },
					body: { branch: input },
					throwOnError: false,
					signal,
				}),
			(data) => data.branch,
		);
	}

	/**
	 * Resolves to the deleted branch as Neon returned it when accepting the delete, or
	 * `null` when Neon answers 204 because no branch has that id (never existed or
	 * already deleted).
	 *
	 * Neon removes the branch when it accepts the delete, and the returned operations
	 * clean up afterwards. With readiness polling on, a failed operation is checked
	 * against a read-back: the call resolves if the branch reads 404, while other cleanup
	 * may still be running, and keeps the operation error otherwise.
	 *
	 * @apiCall DELETE /projects/{project_id}/branches/{branch_id}
	 * @apiCall GET /projects/{project_id}/branches/{branch_id}
	 */
	delete(params: BranchDeleteParams): Promise<Outcome<Branch | null, DThrow>>;
	delete<Throw extends boolean = DThrow>(
		params: BranchDeleteParams,
		opts: CallOptions<Throw>,
	): Promise<Outcome<Branch | null, Throw>>;
	async delete(
		params: BranchDeleteParams,
		opts?: CallOptions,
	): Promise<Branch | null | NeonResult<Branch | null>> {
		const shouldThrow = this.#ctx.shouldThrow(opts);
		const error = validateParams(params, "branches.delete", {
			projectId: "string",
			branchId: "string",
		});
		if (error)
			return invalidParamsResult<Branch | null>(error, shouldThrow);
		const { projectId, branchId } = params;
		const path = { project_id: projectId, branch_id: branchId };
		// `execute` drops the body when readiness polling fails, and the read-back
		// below still has to return the branch Neon accepted for deletion.
		let accepted: Branch | null = null;
		const deleted = await this.#ctx.execute(
			opts,
			async (client, signal) => {
				const result = await deleteProjectBranch({
					client,
					path,
					throwOnError: false,
					signal,
				});
				accepted = deletedBranch(result.data);
				return result;
			},
			deletedBranch,
		);
		if (!(deleted.error instanceof NeonOperationError)) {
			return finalize(deleted, shouldThrow);
		}
		const readBack = await this.#ctx.executeVoid(
			{ ...opts, waitForReadiness: false },
			(client, signal) =>
				getProjectBranch({ client, path, throwOnError: false, signal }),
		);
		if (readBack.error instanceof NeonNotFoundError) {
			return finalize(ok(accepted), shouldThrow);
		}
		if (readBack.error instanceof NeonAbortError) {
			return finalize(err<Branch | null>(readBack.error), shouldThrow);
		}
		return finalize(deleted, shouldThrow);
	}

	createAndConnect(
		params: BranchCreateAndConnectParams,
	): Promise<Outcome<BranchConnection, DThrow>>;
	createAndConnect<Throw extends boolean = DThrow>(
		params: BranchCreateAndConnectParams,
		opts: CallOptions<Throw>,
	): Promise<Outcome<BranchConnection, Throw>>;
	async createAndConnect(
		params: BranchCreateAndConnectParams,
		opts?: CallOptions<boolean>,
	): Promise<BranchConnection | NeonResult<BranchConnection>> {
		const error = validateParams(params, "branches.createAndConnect", {
			projectId: "string",
		});
		if (error)
			return invalidParamsResult<BranchConnection>(
				error,
				this.#ctx.shouldThrow(opts),
			);
		const { projectId, pooled = true, name, parentId, compute } = params;
		const shouldThrow =
			opts?.throwOnError ?? this.#ctx.defaults.throwOnError;
		const result = await this.#ctx.execute(
			{ ...opts, waitForReadiness: this.#ctx.resolveWait(opts, true) },
			(client, signal) =>
				createProjectBranch({
					client,
					path: { project_id: projectId },
					body: {
						branch: {
							name,
							parent_id: parentId,
						},
						endpoints: [readWriteEndpoint(compute)],
					},
					throwOnError: false,
					signal,
				}),
			(data) => data,
		);
		if (result.error) {
			return finalize(
				err<BranchConnection>(
					explainExpiringParent(result.error, parentId),
				),
				shouldThrow,
			);
		}
		const out = withConnectionString(
			result,
			(data) => data.connection_uris,
			(data, connectionString) => ({
				branch: data.branch,
				endpoint: data.endpoints[0],
				connectionString,
			}),
			pooled,
		);
		return finalize(out, shouldThrow);
	}

	/**
	 * Resolve the project's default branch (by the `default` flag — not by name).
	 * Returns a {@link NeonClientError} when no default branch is found.
	 */
	getDefault(
		params: BranchGetDefaultParams,
	): Promise<Outcome<Branch, DThrow>>;
	getDefault<Throw extends boolean = DThrow>(
		params: BranchGetDefaultParams,
		opts: CallOptions<Throw>,
	): Promise<Outcome<Branch, Throw>>;
	async getDefault(
		params: BranchGetDefaultParams,
		opts?: CallOptions,
	): Promise<Branch | NeonResult<Branch>> {
		const error = validateParams(params, "branches.getDefault", {
			projectId: "string",
		});
		if (error)
			return invalidParamsResult<Branch>(
				error,
				this.#ctx.shouldThrow(opts),
			);
		const { projectId } = params;
		const shouldThrow =
			opts?.throwOnError ?? this.#ctx.defaults.throwOnError;
		const result = await this.#ctx.execute(
			opts,
			(client, signal) =>
				listProjectBranches({
					client,
					path: { project_id: projectId },
					throwOnError: false,
					signal,
				}),
			(data) => data.branches,
		);
		if (result.error)
			return finalize(err<Branch>(result.error), shouldThrow);
		const branch = result.data.find((candidate) => candidate.default);
		if (!branch) {
			return finalize(
				err<Branch>(
					new NeonClientError(
						"No default branch found for the project.",
					),
				),
				shouldThrow,
			);
		}
		return finalize(ok(branch), shouldThrow);
	}

	/** @apiCall POST /projects/{project_id}/branches/{branch_id}/set_as_default */
	setDefault(
		params: BranchSetDefaultParams,
	): Promise<Outcome<Branch, DThrow>>;
	setDefault<Throw extends boolean = DThrow>(
		params: BranchSetDefaultParams,
		opts: CallOptions<Throw>,
	): Promise<Outcome<Branch, Throw>>;
	setDefault(
		params: BranchSetDefaultParams,
		opts?: CallOptions,
	): Promise<Branch | NeonResult<Branch>> {
		const error = validateParams(params, "branches.setDefault", {
			projectId: "string",
			branchId: "string",
		});
		if (error)
			return invalidParamsResult<Branch>(
				error,
				this.#ctx.shouldThrow(opts),
			);
		const { projectId, branchId } = params;
		return this.#ctx.run(
			opts,
			(client, signal) =>
				setDefaultProjectBranch({
					client,
					path: { project_id: projectId, branch_id: branchId },
					throwOnError: false,
					signal,
				}),
			(data) => data.branch,
		);
	}

	/**
	 * Uses the parent's current HEAD; use raw `restoreProjectBranch` for an LSN or timestamp.
	 *
	 * @apiCall GET /projects/{project_id}/branches/{branch_id}
	 * @apiCall POST /projects/{project_id}/branches/{branch_id}/restore
	 */
	resetFromParent(
		params: BranchResetFromParentParams,
	): Promise<Outcome<Branch, DThrow>>;
	resetFromParent<Throw extends boolean = DThrow>(
		params: BranchResetFromParentParams,
		opts: CallOptions<Throw>,
	): Promise<Outcome<Branch, Throw>>;
	async resetFromParent(
		params: BranchResetFromParentParams,
		opts?: CallOptions,
	): Promise<Branch | NeonResult<Branch>> {
		const error = validateParams(params, "branches.resetFromParent", {
			projectId: "string",
			branchId: "string",
		});
		if (error)
			return invalidParamsResult<Branch>(
				error,
				this.#ctx.shouldThrow(opts),
			);
		const { projectId, branchId, preserveUnderName } = params;
		const shouldThrow =
			opts?.throwOnError ?? this.#ctx.defaults.throwOnError;
		const current = await this.#ctx.execute(
			opts,
			(client, signal) =>
				getProjectBranch({
					client,
					path: { project_id: projectId, branch_id: branchId },
					throwOnError: false,
					signal,
				}),
			(data) => data.branch,
		);
		if (current.error) {
			return finalize(err<Branch>(current.error), shouldThrow);
		}
		const parentId = current.data.parent_id;
		if (!parentId) {
			return finalize(
				err<Branch>(
					new NeonClientError(
						"Branch has no parent and cannot be reset.",
					),
				),
				shouldThrow,
			);
		}
		return this.#ctx.run(
			opts,
			(client, signal) =>
				restoreProjectBranch({
					client,
					path: { project_id: projectId, branch_id: branchId },
					body: {
						source_branch_id: parentId,
						...(preserveUnderName === undefined
							? {}
							: { preserve_under_name: preserveUnderName }),
					},
					throwOnError: false,
					signal,
				}),
			(data) => data.branch,
		);
	}

	/**
	 * Returns a unified SQL diff; omitting `baseBranchId` uses the parent branch.
	 *
	 * @apiCall GET /projects/{project_id}/branches/{branch_id}/compare_schema
	 */
	compareSchema(
		params: BranchCompareSchemaParams,
	): Promise<Outcome<BranchSchemaCompareResponse, DThrow>>;
	compareSchema<Throw extends boolean = DThrow>(
		params: BranchCompareSchemaParams,
		opts: CallOptions<Throw>,
	): Promise<Outcome<BranchSchemaCompareResponse, Throw>>;
	compareSchema(
		params: BranchCompareSchemaParams,
		opts?: CallOptions,
	): Promise<
		BranchSchemaCompareResponse | NeonResult<BranchSchemaCompareResponse>
	> {
		const error = validateParams(params, "branches.compareSchema", {
			projectId: "string",
			branchId: "string",
			databaseName: "string",
		});
		if (error)
			return invalidParamsResult<BranchSchemaCompareResponse>(
				error,
				this.#ctx.shouldThrow(opts),
			);
		const {
			projectId,
			branchId,
			databaseName,
			baseBranchId,
			lsn,
			timestamp,
			baseLsn,
			baseTimestamp,
		} = params;
		return this.#ctx.run(
			opts,
			(client, signal) =>
				getProjectBranchSchemaComparison({
					client,
					path: { project_id: projectId, branch_id: branchId },
					query: {
						db_name: databaseName,
						...(baseBranchId === undefined
							? {}
							: { base_branch_id: baseBranchId }),
						...(lsn === undefined ? {} : { lsn }),
						...(timestamp === undefined ? {} : { timestamp }),
						...(baseLsn === undefined ? {} : { base_lsn: baseLsn }),
						...(baseTimestamp === undefined
							? {}
							: { base_timestamp: baseTimestamp }),
					},
					throwOnError: false,
					signal,
				}),
			(data) => data,
		);
	}

	/**
	 * Complete (commit) a restore previously started with `snapshots.restore({ finalize: false })`:
	 * moves computes onto the restored branch and renames the replaced one. This is **only**
	 * the second step — it does not restore anything itself.
	 *
	 * @apiCall POST /projects/{project_id}/branches/{branch_id}/restore/finalize
	 */
	finalizeRestore(
		params: BranchFinalizeRestoreParams,
	): Promise<Outcome<void, DThrow>>;
	finalizeRestore<Throw extends boolean = DThrow>(
		params: BranchFinalizeRestoreParams,
		opts: CallOptions<Throw>,
	): Promise<Outcome<void, Throw>>;
	finalizeRestore(
		params: BranchFinalizeRestoreParams,
		opts?: CallOptions,
	): Promise<void | NeonResult<void>> {
		const error = validateParams(params, "branches.finalizeRestore", {
			projectId: "string",
			branchId: "string",
		});
		if (error)
			return invalidParamsResult<void>(
				error,
				this.#ctx.shouldThrow(opts),
			);
		const { projectId, branchId, name } = params;
		return this.#ctx.run(
			opts,
			(client, signal) =>
				finalizeRestoreBranch({
					client,
					path: { project_id: projectId, branch_id: branchId },
					body: { name },
					throwOnError: false,
					signal,
				}),
			() => undefined,
		);
	}
}

function parseCreateInput(input?: CreateInput):
	| {
			error: NeonClientError;
	  }
	| {
			error?: undefined;
			branch: BranchFields;
			noCompute: boolean;
			compute?: ComputeSettings;
	  } {
	if (input === undefined) {
		return { branch: {}, noCompute: false };
	}
	if (input.noCompute === true) {
		if ("compute" in input && input.compute !== undefined) {
			return {
				error: new NeonClientError(NO_COMPUTE_WITH_COMPUTE),
			};
		}
		const { noCompute: _noCompute, compute: _compute, ...branch } = input;
		return { branch, noCompute: true };
	}
	const { noCompute: _noCompute, compute, ...branch } = input;
	return { branch, noCompute: false, compute };
}
