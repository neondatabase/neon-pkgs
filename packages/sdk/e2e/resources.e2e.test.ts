import {
	createProject,
	deleteProject,
	uniqueProjectName,
} from "@neon/e2e-harness";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	NeonApiError,
	type NeonClient,
	NeonNotFoundError,
} from "../src/index.js";
import { expectOk, makeClient } from "./helpers.js";

/**
 * The resource CRUD spine, exercised against one shared project. Creating a project per
 * test would triple the runtime for no extra signal — the fixtures they need (a default
 * branch, its endpoint, its role) come with any project.
 *
 * Mutations still serialize at the project. A call that returns before its operations
 * finish rejects the next one with "project already has running conflicting operations",
 * so every mutating call here waits (`waitForReadiness: true`, or a method default that
 * already waits).
 *
 * The project is created through the harness rather than the SDK so that a regression in
 * `projects.create` fails its own test in `workflows.e2e.test.ts` instead of taking the
 * whole file's setup down with it.
 */
describe.sequential("e2e — @neon/sdk resources against the real API", () => {
	let neon: NeonClient<false>;
	let projectId: string;
	let defaultBranchId: string;

	beforeAll(async () => {
		neon = makeClient();
		projectId = await createProject({ name: uniqueProjectName("sdk-res") });
		const main = expectOk(await neon.branches.getDefault({ projectId }));
		defaultBranchId = main.id;
	});

	afterAll(async () => {
		if (projectId) await deleteProject(projectId);
	});

	it("round-trips a branch through create, get, update and delete", async () => {
		const created = expectOk(
			await neon.branches.create({
				projectId,
				name: "crud",
				parent_id: defaultBranchId,
				noCompute: true,
			}),
		);
		expect(created.name).toBe("crud");

		const fetched = expectOk(
			await neon.branches.get({ projectId, branchId: created.id }),
		);
		expect(fetched.id).toBe(created.id);

		const renamed = expectOk(
			await neon.branches.update(
				{ projectId, branchId: created.id, name: "crud-renamed" },
				{ waitForReadiness: true },
			),
		);
		expect(renamed.name).toBe("crud-renamed");

		expectOk(
			await neon.branches.delete(
				{ projectId, branchId: created.id },
				{
					waitForReadiness: true,
				},
			),
		);

		const { error } = await neon.branches.get({
			projectId,
			branchId: created.id,
		});
		expect(error).toBeInstanceOf(NeonNotFoundError);
	});

	it("compares schemas and resets a child back to its parent", async () => {
		const child = expectOk(
			await neon.branches.createAndConnect({
				projectId,
				name: "reset-child",
				parentId: defaultBranchId,
			}),
		);
		const branchId = child.branch.id;
		const roles = expectOk(
			await neon.postgres.roles.list({ projectId, branchId }),
		);
		const owner = roles[0];
		if (!owner) throw new Error("child branch has no role");

		const matching = expectOk(
			await neon.branches.compareSchema({
				projectId,
				branchId,
				databaseName: "neondb",
				baseBranchId: defaultBranchId,
			}),
		);
		expect(matching.diff ?? "").toBe("");

		expectOk(
			await neon.postgres.databases.create(
				{
					projectId,
					branchId,
					name: "child_only",
					owner_name: owner.name,
				},
				{ waitForReadiness: true },
			),
		);

		expectOk(
			await neon.branches.resetFromParent(
				{ projectId, branchId },
				{
					waitForReadiness: true,
				},
			),
		);
		const after = expectOk(
			await neon.postgres.databases.list({ projectId, branchId }),
		);
		expect(after.map((database) => database.name)).not.toContain(
			"child_only",
		);
		const matchingAgain = expectOk(
			await neon.branches.compareSchema({
				projectId,
				branchId,
				databaseName: "neondb",
				baseBranchId: defaultBranchId,
			}),
		);
		expect(matchingAgain.diff ?? "").toBe("");

		expectOk(
			await neon.branches.delete(
				{ projectId, branchId },
				{
					waitForReadiness: true,
				},
			),
		);
	});

	it("creates a branch with its compute and a connection string in one call", async () => {
		const created = expectOk(
			await neon.branches.createAndConnect({
				projectId,
				name: "with-compute",
				parentId: defaultBranchId,
			}),
		);

		expect(created.branch.name).toBe("with-compute");
		expect(created.endpoint.branch_id).toBe(created.branch.id);
		expect(created.connectionString).toMatch(/^postgresql:\/\//);

		// The endpoint the workflow reports must be the one the API actually attached.
		const endpoints = expectOk(
			await neon.postgres.endpoints.listByBranch({
				projectId,
				branchId: created.branch.id,
			}),
		);
		expect(endpoints.map((endpoint) => endpoint.id)).toContain(
			created.endpoint.id,
		);

		expectOk(
			await neon.branches.delete(
				{ projectId, branchId: created.branch.id },
				{
					waitForReadiness: true,
				},
			),
		);
	});

	it("attaches a read-write endpoint unless noCompute is true", async () => {
		const withCompute = expectOk(
			await neon.branches.create({
				projectId,
				name: "with-endpoint",
				parent_id: defaultBranchId,
			}),
		);
		const attached = expectOk(
			await neon.postgres.endpoints.listByBranch({
				projectId,
				branchId: withCompute.id,
			}),
		);
		expect(
			attached.filter((endpoint) => endpoint.type === "read_write"),
		).toHaveLength(1);

		const bare = expectOk(
			await neon.branches.create({
				projectId,
				name: "bare",
				parent_id: defaultBranchId,
				noCompute: true,
			}),
		);
		const none = expectOk(
			await neon.postgres.endpoints.listByBranch({
				projectId,
				branchId: bare.id,
			}),
		);
		expect(none).toEqual([]);

		const deleted = expectOk(
			await neon.branches.delete(
				{ projectId, branchId: withCompute.id },
				{
					waitForReadiness: true,
				},
			),
		);
		expect(deleted?.id).toBe(withCompute.id);
		expect(
			expectOk(
				await neon.branches.delete({
					projectId,
					branchId: withCompute.id,
				}),
			),
		).toBeNull();
		expectOk(
			await neon.branches.delete(
				{ projectId, branchId: bare.id },
				{
					waitForReadiness: true,
				},
			),
		);
	});

	it("explains why a branch with an expiration date cannot be a parent", async () => {
		const expiring = expectOk(
			await neon.branches.create({
				projectId,
				name: "expiring-parent",
				parent_id: defaultBranchId,
				noCompute: true,
				expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
			}),
		);

		const { data, error } = await neon.branches.create({
			projectId,
			name: "scratch-child",
			parent_id: expiring.id,
			noCompute: true,
		});

		expect(data).toBeUndefined();
		expect(error).toBeInstanceOf(NeonApiError);
		expect(error).toMatchObject({
			status: 400,
			code: "BRANCHING_IS_NOT_ALLOWED",
		});
		expect(error?.message).toContain(
			`remove the expiration from ${expiring.id} (update it with expires_at: null)`,
		);

		expectOk(
			await neon.branches.delete(
				{ projectId, branchId: expiring.id },
				{ waitForReadiness: true },
			),
		);
	});

	it("manages roles, including the two different password shapes", async () => {
		const before = expectOk(
			await neon.postgres.roles.list({
				projectId,
				branchId: defaultBranchId,
			}),
		);
		expect(before.length).toBeGreaterThan(0);

		const created = expectOk(
			await neon.postgres.roles.create(
				{ projectId, branchId: defaultBranchId, name: "e2e_role" },
				{ waitForReadiness: true },
			),
		);
		expect(created.name).toBe("e2e_role");

		// `password` unwraps to a bare string, `resetPassword` returns the whole Role —
		// an asymmetry that's easy to break when the response mapping is touched.
		const password = expectOk(
			await neon.postgres.roles.password({
				projectId,
				branchId: defaultBranchId,
				roleName: "e2e_role",
			}),
		);
		expect(typeof password).toBe("string");
		expect(password.length).toBeGreaterThan(0);

		const reset = expectOk(
			await neon.postgres.roles.resetPassword(
				{ projectId, branchId: defaultBranchId, roleName: "e2e_role" },
				{ waitForReadiness: true },
			),
		);
		expect(reset.name).toBe("e2e_role");
		expect(reset.password).not.toBe(password);

		expectOk(
			await neon.postgres.roles.delete(
				{ projectId, branchId: defaultBranchId, roleName: "e2e_role" },
				{ waitForReadiness: true },
			),
		);
		const after = expectOk(
			await neon.postgres.roles.list({
				projectId,
				branchId: defaultBranchId,
			}),
		);
		expect(after.map((role) => role.name)).not.toContain("e2e_role");
	});

	it("round-trips a database", async () => {
		const roles = expectOk(
			await neon.postgres.roles.list({
				projectId,
				branchId: defaultBranchId,
			}),
		);
		const owner = roles[0];
		if (!owner) throw new Error("project has no role to own a database");

		const created = expectOk(
			await neon.postgres.databases.create(
				{
					projectId,
					branchId: defaultBranchId,
					name: "e2e_db",
					owner_name: owner.name,
				},
				{ waitForReadiness: true },
			),
		);
		expect(created.name).toBe("e2e_db");

		const fetched = expectOk(
			await neon.postgres.databases.get({
				projectId,
				branchId: defaultBranchId,
				databaseName: "e2e_db",
			}),
		);
		expect(fetched.owner_name).toBe(owner.name);

		expectOk(
			await neon.postgres.databases.delete(
				{
					projectId,
					branchId: defaultBranchId,
					databaseName: "e2e_db",
				},
				{ waitForReadiness: true },
			),
		);
		const after = expectOk(
			await neon.postgres.databases.list({
				projectId,
				branchId: defaultBranchId,
			}),
		);
		expect(after.map((db) => db.name)).not.toContain("e2e_db");
	});

	it("lists and fetches the default branch's endpoint", async () => {
		const all = expectOk(await neon.postgres.endpoints.list({ projectId }));
		const byBranch = expectOk(
			await neon.postgres.endpoints.listByBranch({
				projectId,
				branchId: defaultBranchId,
			}),
		);
		expect(byBranch.length).toBeGreaterThan(0);
		expect(all.map((endpoint) => endpoint.id)).toEqual(
			expect.arrayContaining(byBranch.map((endpoint) => endpoint.id)),
		);

		const first = byBranch[0];
		if (!first) throw new Error("default branch has no endpoint");
		const fetched = expectOk(
			await neon.postgres.endpoints.get({
				projectId,
				endpointId: first.id,
			}),
		);
		expect(fetched.id).toBe(first.id);
		expect(fetched.branch_id).toBe(defaultBranchId);
	});

	it("restart with waitForReadiness returns the endpoint a later get reads", async () => {
		const [endpoint] = expectOk(
			await neon.postgres.endpoints.listByBranch({
				projectId,
				branchId: defaultBranchId,
			}),
		);
		if (!endpoint) throw new Error("default branch has no endpoint");
		const params = { projectId, endpointId: endpoint.id };
		// Restart rejects a suspended compute, and the suspend timeout may have passed.
		expectOk(
			await neon.postgres.endpoints.start(params, {
				waitForReadiness: true,
			}),
		);

		const restarted = expectOk(
			await neon.postgres.endpoints.restart(params, {
				waitForReadiness: true,
			}),
		);
		const fetched = expectOk(await neon.postgres.endpoints.get(params));
		expect(fetched.current_state).toBe("active");
		expect({
			current_state: restarted.current_state,
			pending_state: restarted.pending_state,
			started_at: restarted.started_at,
		}).toEqual({
			current_state: fetched.current_state,
			pending_state: fetched.pending_state,
			started_at: fetched.started_at,
		});
	});

	it("waitFor resolves against operations the project has already run", async () => {
		const operations = expectOk(
			await neon.operations.list({ projectId }).all(),
		);
		expect(operations.length).toBeGreaterThan(0);

		// Everything this project has done is finished by now, so waitFor must recognise
		// the terminal states and return rather than poll until the timeout.
		expectOk(
			await neon.operations.waitFor({
				operations: operations.slice(0, 5),
			}),
		);

		const single = operations[0];
		if (!single) throw new Error("unreachable");
		const fetched = expectOk(
			await neon.operations.get({ projectId, operationId: single.id }),
		);
		expect(fetched.id).toBe(single.id);
	});

	it("polls a create's pending operations concurrently", async () => {
		const polls: { id: string; start: number; end: number }[] = [];
		const recording = makeClient(async (input, init) => {
			const request = new Request(input, init);
			const id = /\/operations\/([^/?]+)$/.exec(
				new URL(request.url).pathname,
			)?.[1];
			const start = performance.now();
			const response = await fetch(request);
			if (id !== undefined) {
				polls.push({ id, start, end: performance.now() });
			}
			return response;
		});

		const created = expectOk(
			await recording.branches.create(
				{
					projectId,
					name: "concurrent-polls",
					parent_id: defaultBranchId,
				},
				{ waitForReadiness: true },
			),
		);
		try {
			const polled = new Set(polls.map((poll) => poll.id));
			if (polled.size < 2) {
				throw new Error(
					`expected the create to wait on at least two operations, polled ${polled.size}`,
				);
			}
			const maxInFlight = Math.max(
				...polls.map(
					(poll) =>
						polls.filter(
							(other) =>
								other.start <= poll.start &&
								poll.start < other.end,
						).length,
				),
			);
			expect(maxInFlight).toBeGreaterThan(1);
		} finally {
			expectOk(
				await neon.branches.delete(
					{ projectId, branchId: created.id },
					{ waitForReadiness: true },
				),
			);
		}
	});

	it("a wait timeout carries outstanding operations so waitFor can resume", async () => {
		const { data, error } = await neon.branches.create(
			{
				projectId,
				name: "wait-timeout-resume",
				parent_id: defaultBranchId,
				noCompute: true,
			},
			{
				waitForReadiness: true,
				wait: { timeoutMs: 1, pollIntervalMs: 1 },
			},
		);

		let branchId: string | undefined = data?.id;
		try {
			if (error === undefined) {
				throw new Error(
					`expected a wait timeout: the API finished the create in under 1ms (branch ${data?.id})`,
				);
			}
			expect(error.kind).toBe("timeout");
			if (error.kind !== "timeout" || error.source !== "wait") {
				throw new Error(`unexpected error: ${error.kind}`);
			}
			expect(error.operations.length).toBeGreaterThan(0);
			for (const op of error.operations) {
				expect(op.project_id).toBe(projectId);
			}
			branchId =
				error.operations.find((op) => op.branch_id)?.branch_id ??
				branchId;
			expectOk(
				await neon.operations.waitFor({ operations: error.operations }),
			);
			if (branchId) {
				const branch = expectOk(
					await neon.branches.get({ projectId, branchId }),
				);
				expect(branch.id).toBe(branchId);
			}
		} finally {
			if (branchId) {
				await neon.branches.delete(
					{ projectId, branchId },
					{
						waitForReadiness: true,
					},
				);
			}
		}
	});

	it("creates, reveals, rotates and revokes a branch credential", async () => {
		let tokenId: string | undefined;
		const expiresAt = new Date(
			Math.ceil(Date.now() / 1000) * 1000 + 60 * 60_000,
		).toISOString();
		try {
			const created = expectOk(
				await neon.credentials.create({
					projectId,
					branchId: defaultBranchId,
					name: "sdk-e2e",
					scopes: ["storage:read"],
					principal_type: "user",
					expires_at: expiresAt,
				}),
			);
			tokenId = created.token_id;
			expect(created.api_token.length).toBeGreaterThan(0);
			expect(created.s3_secret_access_key.length).toBeGreaterThan(0);
			expect(Date.parse(created.expires_at ?? "")).toBe(
				Date.parse(expiresAt),
			);

			const revealed = expectOk(
				await neon.credentials.reveal({
					projectId,
					branchId: defaultBranchId,
					tokenId: created.token_id,
				}),
			);
			expect(revealed.token_id).toBe(created.token_id);
			expect(revealed.api_token).toBe(created.api_token);
			expect(revealed).not.toHaveProperty("branch_id");

			const rotated = expectOk(
				await neon.credentials.rotate({
					projectId,
					branchId: defaultBranchId,
					tokenId: created.token_id,
				}),
			);
			expect(rotated.token_id).toBe(created.token_id);
			expect(rotated.api_token).not.toBe(created.api_token);
			expect(rotated.expires_at).toBe(created.expires_at);

			expectOk(
				await neon.credentials.revoke({
					projectId,
					branchId: defaultBranchId,
					tokenId: created.token_id,
				}),
			);
			tokenId = undefined;

			const { error } = await neon.credentials.reveal({
				projectId,
				branchId: defaultBranchId,
				tokenId: created.token_id,
			});
			expect(error).toBeInstanceOf(NeonNotFoundError);
		} finally {
			if (tokenId) {
				await neon.credentials.revoke({
					projectId,
					branchId: defaultBranchId,
					tokenId,
				});
			}
		}
	});
});
