import { createServer, type RequestListener, type Server } from "node:http";
import type { Branch, Operation } from "@neon/sdk";
import { afterEach, describe, expect, it } from "vitest";
import { getApiClient } from "../api.js";
import { matchErrorCode } from "../errors.js";
import {
	createBranch,
	pickBranchInteractively,
	promptNewBranchName,
	waitForCreateBranchOperations,
} from "./branch_picker.js";

const startServer = async (
	handler: RequestListener,
): Promise<{ server: Server; url: string }> => {
	const server = createServer(handler);
	await new Promise<void>((resolve) => server.listen(0, resolve));
	const address = server.address();
	if (address === null || typeof address === "string") {
		throw new Error("test server has no port");
	}
	return { server, url: `http://127.0.0.1:${address.port}` };
};

const closeServer = async (server: Server): Promise<void> => {
	server.closeAllConnections();
	await new Promise((resolve) => server.close(resolve));
};

const makeOperation = (
	id: string,
	action: Operation["action"],
	status: Operation["status"],
	error?: string,
): Operation => ({
	id,
	project_id: "proj-1",
	branch_id: "br-child",
	action,
	status,
	failures_count: 0,
	total_duration_ms: 0,
	created_at: "2026-12-10T00:00:00Z",
	updated_at: "2026-12-10T00:00:00Z",
	...(error ? { error } : {}),
});

const defaultBranch: Branch = {
	id: "br-main",
	project_id: "proj-1",
	name: "main",
	default: true,
	protected: false,
	current_state: "ready",
	state_changed_at: "2026-12-10T00:00:00Z",
	creation_source: "console",
	cpu_used_sec: 0,
	compute_time_seconds: 0,
	active_time_seconds: 0,
	written_data_bytes: 0,
	data_transfer_bytes: 0,
	created_at: "2026-12-10T00:00:00Z",
	updated_at: "2026-12-10T00:00:00Z",
};

describe("pickBranchInteractively", () => {
	const originalStdoutIsTTY = process.stdout.isTTY;
	const originalStdinIsTTY = process.stdin.isTTY;
	const originalCi = process.env.CI;

	afterEach(() => {
		process.stdout.isTTY = originalStdoutIsTTY;
		process.stdin.isTTY = originalStdinIsTTY;
		if (originalCi === undefined) {
			delete process.env.CI;
		} else {
			process.env.CI = originalCi;
		}
	});

	it("throws the caller-supplied message when there is no interactive terminal", async () => {
		// Force the non-interactive condition deterministically (vitest usually pipes stdout,
		// but a developer running this in a real terminal would otherwise hit the prompt).
		process.stdout.isTTY = false;

		await expect(
			pickBranchInteractively([], {
				message: "Which branch would you like to link?",
				nonInteractiveMessage: "no TTY: pass a branch explicitly",
			}),
		).rejects.toThrow("no TTY: pass a branch explicitly");
	});

	it("throws when stdout is a TTY but stdin is piped", async () => {
		delete process.env.CI;
		process.stdout.isTTY = true;
		process.stdin.isTTY = false;

		await expect(
			pickBranchInteractively([], {
				message: "Which branch would you like to link?",
				nonInteractiveMessage:
					"No interactive terminal. Pass --branch <name-or-id>.",
			}),
		).rejects.toThrow(
			"No interactive terminal. Pass --branch <name-or-id>.",
		);
	});

	it("throws when stdin is a TTY but stdout is piped", async () => {
		delete process.env.CI;
		process.stdin.isTTY = true;
		process.stdout.isTTY = false;

		await expect(
			pickBranchInteractively([], {
				message: "Which branch would you like to link?",
				nonInteractiveMessage:
					"No interactive terminal. Pass --branch <name-or-id>.",
			}),
		).rejects.toThrow(
			"No interactive terminal. Pass --branch <name-or-id>.",
		);
	});

	it("uses the message verbatim so each command can tailor its guidance", async () => {
		process.stdout.isTTY = false;

		await expect(
			pickBranchInteractively([], {
				message: "Which branch would you like to check out?",
				nonInteractiveMessage:
					"No interactive terminal. Pass a branch name or id (e.g. `neon checkout main`), " +
					"or run interactively to pick one from a list.",
			}),
		).rejects.toThrow(/neon checkout main/);
	});

	it("promptNewBranchName rejects with NON_INTERACTIVE when either stream is not a TTY", async () => {
		delete process.env.CI;
		process.stdout.isTTY = true;
		process.stdin.isTTY = false;

		let thrown: unknown;
		try {
			await promptNewBranchName([]);
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(Error);
		expect((thrown as Error).message).toBe(
			"No interactive terminal. Pass a branch name explicitly.",
		);
		expect(matchErrorCode((thrown as Error).message)).toBe(
			"NON_INTERACTIVE",
		);
	});
});

describe("createBranch", () => {
	it("waits for create_branch operations to finish and ignores other actions", async () => {
		const requests: string[] = [];
		let polls = 0;
		const { server, url } = await startServer((req, res) => {
			requests.push(`${req.method} ${req.url}`);
			res.setHeader("content-type", "application/json");
			if (
				req.method === "POST" &&
				req.url === "/projects/proj-1/branches"
			) {
				res.end(
					JSON.stringify({
						branch: {
							...defaultBranch,
							id: "br-child",
							name: "dev",
							default: false,
						},
						operations: [
							makeOperation(
								"op-create",
								"create_branch",
								"running",
							),
							makeOperation(
								"op-compute",
								"start_compute",
								"scheduling",
							),
						],
					}),
				);
				return;
			}
			if (
				req.method === "GET" &&
				req.url === "/projects/proj-1/operations/op-create"
			) {
				polls += 1;
				res.end(
					JSON.stringify({
						operation: makeOperation(
							"op-create",
							"create_branch",
							polls >= 2 ? "finished" : "running",
						),
					}),
				);
				return;
			}
			res.statusCode = 404;
			res.end("{}");
		});
		try {
			const apiClient = getApiClient({
				apiKey: "test-key",
				apiHost: url,
			});
			const branchId = await createBranch(apiClient, "proj-1", "dev", [
				defaultBranch,
			]);

			expect(branchId).toBe("br-child");
			expect(requests).toEqual([
				"POST /projects/proj-1/branches",
				"GET /projects/proj-1/operations/op-create",
				"GET /projects/proj-1/operations/op-create",
			]);
		} finally {
			await closeServer(server);
		}
	});

	it("throws when the create_branch operation fails", async () => {
		const { server, url } = await startServer((req, res) => {
			res.setHeader("content-type", "application/json");
			if (
				req.method === "POST" &&
				req.url === "/projects/proj-1/branches"
			) {
				res.end(
					JSON.stringify({
						branch: {
							...defaultBranch,
							id: "br-child",
							name: "dev",
							default: false,
						},
						operations: [
							makeOperation(
								"op-create",
								"create_branch",
								"running",
							),
						],
					}),
				);
				return;
			}
			if (
				req.method === "GET" &&
				req.url === "/projects/proj-1/operations/op-create"
			) {
				res.end(
					JSON.stringify({
						operation: makeOperation(
							"op-create",
							"create_branch",
							"failed",
							"bucket clone failed",
						),
					}),
				);
				return;
			}
			res.statusCode = 404;
			res.end("{}");
		});
		try {
			const apiClient = getApiClient({
				apiKey: "test-key",
				apiHost: url,
			});
			await expect(
				createBranch(apiClient, "proj-1", "dev", [defaultBranch]),
			).rejects.toThrow(
				'Branch creation operation op-create ended with status "failed": bucket clone failed.',
			);
		} finally {
			await closeServer(server);
		}
	});

	it("returns without polling when operations are absent", async () => {
		const requests: string[] = [];
		const { server, url } = await startServer((req, res) => {
			requests.push(`${req.method} ${req.url}`);
			res.setHeader("content-type", "application/json");
			res.end(
				JSON.stringify({
					branch: {
						...defaultBranch,
						id: "br-child",
						name: "dev",
						default: false,
					},
				}),
			);
		});
		try {
			const apiClient = getApiClient({
				apiKey: "test-key",
				apiHost: url,
			});
			const branchId = await createBranch(apiClient, "proj-1", "dev", [
				defaultBranch,
			]);

			expect(branchId).toBe("br-child");
			expect(requests).toEqual(["POST /projects/proj-1/branches"]);
		} finally {
			await closeServer(server);
		}
	});

	it("times out when create_branch never reaches a terminal state", async () => {
		const { server, url } = await startServer((_req, res) => {
			res.setHeader("content-type", "application/json");
			res.end(
				JSON.stringify({
					operation: makeOperation(
						"op-stuck",
						"create_branch",
						"running",
					),
				}),
			);
		});
		try {
			const apiClient = getApiClient({
				apiKey: "test-key",
				apiHost: url,
			});
			await expect(
				waitForCreateBranchOperations(
					apiClient,
					"proj-1",
					[makeOperation("op-stuck", "create_branch", "running")],
					{ pollIntervalMs: 10, timeoutMs: 35 },
				),
			).rejects.toThrow(
				/Timed out after 35ms waiting for branch creation operation\(s\) \(op-stuck\) to finish\./,
			);
		} finally {
			await closeServer(server);
		}
	});
});
