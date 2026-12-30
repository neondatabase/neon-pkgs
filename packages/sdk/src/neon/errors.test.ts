import { describe, expect, it } from "vitest";
import { getProject } from "../client/raw.gen.js";
import { createNeonClient } from "./client.js";
import {
	describeTransportFailure,
	isNeonError,
	NeonAbortError,
	NeonApiError,
	NeonAuthError,
	NeonClientError,
	NeonError,
	NeonNetworkError,
	NeonNotFoundError,
	NeonOperationError,
	NeonRateLimitError,
	NeonRequestTimeoutError,
	NeonTimeoutError,
	NeonWaitTimeoutError,
	scopedKeyProjectId,
	toNeonError,
} from "./errors.js";

/**
 * Rename the class binding the way a bundler does, then construct. A name derived from the
 * constructor follows the rename; a literal does not. Without this, a regression to
 * `new.target.name` passes every test and only shows up in a minified build.
 */
/** Only the `name` property is touched, so that is all the class needs to expose. */
type NamedClass = { readonly name: string };

function nameAfterMinification(
	construct: () => NeonError,
	cls: NamedClass,
): string {
	const original = Object.getOwnPropertyDescriptor(cls, "name");
	Object.defineProperty(cls, "name", { value: "s", configurable: true });
	try {
		return construct().name;
	} finally {
		if (original) Object.defineProperty(cls, "name", original);
	}
}

const apiInit = { status: 500 };

describe("error names survive minification", () => {
	const cases: Array<[string, () => NeonError, NamedClass]> = [
		["NeonError", () => new NeonError("x", "client"), NeonError],
		["NeonApiError", () => new NeonApiError("x", apiInit), NeonApiError],
		[
			"NeonNotFoundError",
			() => new NeonNotFoundError("x", apiInit),
			NeonNotFoundError,
		],
		["NeonAuthError", () => new NeonAuthError("x", apiInit), NeonAuthError],
		[
			"NeonRateLimitError",
			() => new NeonRateLimitError("x", apiInit),
			NeonRateLimitError,
		],
		[
			"NeonOperationError",
			() =>
				new NeonOperationError("x", {
					operationId: "op-1",
					status: "failed",
				}),
			NeonOperationError,
		],
		[
			"NeonRequestTimeoutError",
			() =>
				new NeonRequestTimeoutError("x", {
					timeoutMs: 1,
				}),
			NeonRequestTimeoutError,
		],
		[
			"NeonWaitTimeoutError",
			() =>
				new NeonWaitTimeoutError("x", {
					timeoutMs: 1,
					operations: [],
				}),
			NeonWaitTimeoutError,
		],
		["NeonAbortError", () => new NeonAbortError("x"), NeonAbortError],
		["NeonNetworkError", () => new NeonNetworkError("x"), NeonNetworkError],
		["NeonClientError", () => new NeonClientError("x"), NeonClientError],
	];

	for (const [expected, construct, cls] of cases) {
		it(`${expected} keeps its name when the class binding is renamed`, () => {
			expect(construct().name).toBe(expected);
			expect(nameAfterMinification(construct, cls)).toBe(expected);
		});
	}
});

describe("NeonTimeoutError", () => {
	it("records which deadline fired and the budget that was exceeded", () => {
		const request = new NeonRequestTimeoutError("x", {
			timeoutMs: 20,
		});
		expect(request.kind).toBe("timeout");
		expect(request.source).toBe("request");
		expect(request.timeoutMs).toBe(20);
		expect(request).toBeInstanceOf(NeonTimeoutError);
		expect(request).toBeInstanceOf(NeonError);
		expect("operations" in request).toBe(false);

		const operations = [
			{
				id: "op-1",
				project_id: "p-1",
				action: "create_timeline" as const,
				status: "running" as const,
				failures_count: 0,
				created_at: "2026-01-01T00:00:00Z",
				updated_at: "2026-01-01T00:00:00Z",
				total_duration_ms: 0,
			},
		];
		const wait = new NeonWaitTimeoutError("x", {
			timeoutMs: 80,
			operations,
		});
		expect(wait.source).toBe("wait");
		expect(wait.timeoutMs).toBe(80);
		expect(wait).toBeInstanceOf(NeonTimeoutError);
		expect(wait.operations).toBe(operations);
	});
});

describe("NeonClientError", () => {
	it("is a client-kind NeonError with optional cause", () => {
		const cause = new Error("inner");
		const error = new NeonClientError("ambiguous selection", { cause });
		expect(error).toBeInstanceOf(NeonClientError);
		expect(error).toBeInstanceOf(NeonError);
		expect(error.kind).toBe("client");
		expect(error.name).toBe("NeonClientError");
		expect(error.cause).toBe(cause);
	});
});

describe("each class reports its literal kind", () => {
	it("matches the discriminant the type system advertises", () => {
		expect(new NeonApiError("x", apiInit).kind).toBe("api");
		expect(new NeonNotFoundError("x", apiInit).kind).toBe("not_found");
		expect(new NeonAuthError("x", apiInit).kind).toBe("auth");
		expect(new NeonRateLimitError("x", apiInit).kind).toBe("rate_limit");
		expect(
			new NeonOperationError("x", {
				operationId: "op-1",
				status: "failed",
			}).kind,
		).toBe("operation");
		expect(
			new NeonRequestTimeoutError("x", {
				timeoutMs: 1,
			}).kind,
		).toBe("timeout");
		expect(
			new NeonWaitTimeoutError("x", {
				timeoutMs: 1,
				operations: [],
			}).kind,
		).toBe("timeout");
		expect(new NeonAbortError("x").kind).toBe("aborted");
		expect(new NeonNetworkError("x").kind).toBe("network");
		expect(new NeonClientError("x").kind).toBe("client");
	});
});

describe("describeTransportFailure", () => {
	it("prefers an errno code over a message", () => {
		const cause = Object.assign(new Error("read ECONNRESET"), {
			code: "ECONNRESET",
		});
		expect(describeTransportFailure(cause)).toBe("ECONNRESET");
	});

	it("finds a code nested under fetch's generic wrapper", () => {
		const root = Object.assign(new Error(""), { code: "ETIMEDOUT" });
		const wrapper = new TypeError("fetch failed", { cause: root });
		expect(describeTransportFailure(wrapper)).toBe("ETIMEDOUT");
	});

	it("falls back to the deepest non-empty message", () => {
		const root = new Error("getaddrinfo ENOTFOUND console.neon.tech");
		const wrapper = new TypeError("fetch failed", { cause: root });
		expect(describeTransportFailure(wrapper)).toBe(
			"getaddrinfo ENOTFOUND console.neon.tech",
		);
	});

	it("keeps the outer message when the root cause has neither code nor message", () => {
		// The shape observed on a redirect the fetch client refused to follow.
		const root = new Error("");
		const wrapper = new TypeError("fetch failed", { cause: root });
		expect(describeTransportFailure(wrapper)).toBe("fetch failed");
	});

	it("reports a usable reason for a non-Error and for a cause cycle", () => {
		expect(describeTransportFailure("nope")).toBe("cause unavailable");

		const a = new Error("");
		const b = new Error("", { cause: a });
		a.cause = b;
		expect(describeTransportFailure(a)).toBe("cause unavailable");
	});
});

describe("isNeonError", () => {
	it("accepts every NeonErrorUnion member and rejects the base class", () => {
		expect(isNeonError(new NeonApiError("x", apiInit))).toBe(true);
		expect(isNeonError(new NeonNotFoundError("x", apiInit))).toBe(true);
		expect(isNeonError(new NeonClientError("x"))).toBe(true);
		expect(
			isNeonError(new NeonRequestTimeoutError("x", { timeoutMs: 1 })),
		).toBe(true);
		expect(
			isNeonError(
				new NeonWaitTimeoutError("x", {
					timeoutMs: 1,
					operations: [],
				}),
			),
		).toBe(true);
		expect(isNeonError(new NeonError("x", "client"))).toBe(false);
		expect(isNeonError(new Error("x"))).toBe(false);
		expect(isNeonError(undefined)).toBe(false);
	});
});

describe("toNeonError", () => {
	it("names the transport reason in the message and exposes it separately", () => {
		const cause = new TypeError("fetch failed", {
			cause: Object.assign(new Error(""), { code: "ECONNREFUSED" }),
		});
		const error = toNeonError(cause, undefined);

		expect(error).toBeInstanceOf(NeonNetworkError);
		expect(error.message).toBe(
			"Network error: no response received from the Neon API (ECONNREFUSED).",
		);
		expect((error as NeonNetworkError).reason).toBe("ECONNREFUSED");
		expect(error.cause).toBe(cause);
	});

	it("explains the root branch limit and keeps the API's values", async () => {
		const body = {
			request_id: "req-1",
			code: "ROOT_BRANCHES_LIMIT_EXCEEDED",
			message: "root branches limit exceeded",
		};
		const neon = createNeonClient({
			apiKey: "test",
			throwOnError: true,
			fetch: async () => Response.json(body, { status: 422 }),
		});

		const explained = {
			kind: "api",
			status: 422,
			code: body.code,
			requestId: body.request_id,
			body,
			message:
				"This project has reached its plan's limit on root branches, which are the branches without a parent_id. Schema-only branches and restored snapshots count toward it. To make room, list the branches and ask the user which root branch to delete, or upgrade the plan. The default branch, protected branches, and branches with children can't be deleted. A normal branch doesn't count toward the limit, but it copies the parent's rows, so don't use one in place of a schema-only branch unless the user agrees. Limits per plan: https://neon.com/docs/guides/branching-schema-only (API error: \"root branches limit exceeded\")",
		};
		await expect(
			neon.branches.create({
				projectId: "p-1",
				init_source: "schema-only",
			}),
		).rejects.toMatchObject(explained);
		await expect(
			neon.snapshots.restore({ projectId: "p-1", snapshotId: "snap-1" }),
		).rejects.toMatchObject(explained);
	});

	it("keeps the API's message for another 422", () => {
		const error = toNeonError(
			{ code: "", message: "cannot delete default branch" },
			new Response(null, { status: 422 }),
		);

		expect(error.message).toBe("cannot delete default branch");
	});
});

describe("transport failures end to end", () => {
	it("surfaces the underlying errno through a real client call", async () => {
		const { client } = createNeonClient({
			apiKey: "test",
			retries: 0,
			fetch: async () => {
				throw new TypeError("fetch failed", {
					cause: Object.assign(new Error("read ECONNRESET"), {
						code: "ECONNRESET",
					}),
				});
			},
		});

		const res = await getProject({ client, path: { project_id: "p-1" } });

		expect(res.error).toBeInstanceOf(NeonNetworkError);
		expect(res.error?.message).toContain("(ECONNRESET)");
		expect((res.error as NeonNetworkError).reason).toBe("ECONNRESET");
	});
});

describe("scopedKeyProjectId", () => {
	it("reads the project from the refusal of a project-scoped key", () => {
		expect(
			scopedKeyProjectId({
				code: "",
				message:
					'not allowed to perform actions outside the project this key is scoped to; subject_project_id:"calm-sky-12345678"',
			}),
		).toBe("calm-sky-12345678");
	});

	it("is undefined for any other error body", () => {
		expect(scopedKeyProjectId({ message: "project not found" })).toBe(
			undefined,
		);
		expect(
			scopedKeyProjectId({
				message: "not allowed for organization API keys",
			}),
		).toBe(undefined);
		expect(scopedKeyProjectId('subject_project_id:"x"')).toBe(undefined);
		expect(scopedKeyProjectId(undefined)).toBe(undefined);
	});
});
