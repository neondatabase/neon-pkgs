import { describe, expect, it } from "vitest";
import { createNeonClient } from "../client.js";
import { NeonAuthError, NeonClientError } from "../errors.js";

/**
 * The scoped `roles.create` path's error contract. The live e2e covers success and
 * Postgres rollbacks; these cover the outcomes a real server will not produce on demand.
 */
type Step = (url: URL) => Response | Promise<Response>;

function scopedClient(steps: Record<string, Step>) {
	const calls: string[] = [];
	const requests: Request[] = [];
	const neon = createNeonClient({
		apiKey: "test",
		retries: 0,
		fetch: async (input, init) => {
			const request = new Request(input, init);
			const url = new URL(request.url);
			const key = `${request.method} ${url.pathname}`;
			calls.push(key);
			requests.push(request);
			const step = steps[key];
			if (!step) throw new Error(`unexpected request ${key}`);
			return step(url);
		},
	});
	return { neon, calls, requests };
}

async function sqlStatements(request: Request | undefined): Promise<string[]> {
	if (!request) throw new Error("no SQL request was sent");
	const body: { queries: { query: string }[] } = await request.clone().json();
	return body.queries.map((query) => query.query);
}

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});

const preflight: Record<string, Step> = {
	"GET /api/v2/projects/p/branches/br/databases": () =>
		json({ databases: [{ name: "neondb", owner_name: "neondb_owner" }] }),
	"GET /api/v2/projects/p/connection_uri": () =>
		json({
			uri: "postgresql://neondb_owner:pw@ep-x.c-1.us-east-2.aws.neon.tech/neondb",
		}),
};

const input = {
	projectId: "p",
	branchId: "br",
	name: "app_reader",
	access: "read_only",
} as const;

describe("roles.create with scoped access", () => {
	it("returns a connection-string auth failure as-is, before any SQL", async () => {
		const { neon, calls } = scopedClient({
			...preflight,
			"GET /api/v2/projects/p/connection_uri": () =>
				json({ message: "unauthorized" }, 401),
		});
		const { error } = await neon.postgres.roles.create(input);
		expect(error).toBeInstanceOf(NeonAuthError);
		expect(calls).not.toContain("POST /sql");
	});

	it("reports an uncertain outcome when the SQL request fails, without assuming it created the role", async () => {
		const { neon } = scopedClient({
			...preflight,
			"POST /sql": () => {
				throw new TypeError("fetch failed", {
					cause: Object.assign(new Error("read ECONNRESET"), {
						code: "ECONNRESET",
					}),
				});
			},
		});
		const { error } = await neon.postgres.roles.create(input);
		expect(error).toBeInstanceOf(NeonClientError);
		expect(error?.message).toContain(
			'Could not confirm whether role "app_reader" was created: the SQL request failed before a response arrived (ECONNRESET).',
		);
		expect(error?.message).toContain(
			"may also have existed before the call",
		);
	});

	it("does not claim login is off when the ALTER ROLE response is lost", async () => {
		let sqlCalls = 0;
		const { neon } = scopedClient({
			...preflight,
			"POST /sql": () => {
				sqlCalls += 1;
				if (sqlCalls === 2) throw new TypeError("fetch failed");
				return json({
					results: Array.from({ length: 5 }, () => ({ rows: [] })),
				});
			},
			"POST /api/v2/projects/p/branches/br/roles/app_reader/reset_password":
				() => json({ role: { name: "app_reader", password: "npg_x" } }),
		});
		const { error } = await neon.postgres.roles.create(input);
		expect(error?.message).toContain(
			"could not confirm that login was enabled",
		);
		expect(error?.message).not.toContain("cannot log in");
	});

	it("reports an uncertain outcome when the SQL response has the wrong shape", async () => {
		const { neon } = scopedClient({
			...preflight,
			"POST /sql": () => json({ results: [] }),
		});
		const { error } = await neon.postgres.roles.create(input);
		expect(error?.message).toContain("without one result per statement");
	});

	it("creates the role NOLOGIN and enables login only after the reset", async () => {
		const { neon, calls, requests } = scopedClient({
			...preflight,
			"POST /sql": async () => {
				const statements = await sqlStatements(requests.at(-1));
				return json({ results: statements.map(() => ({ rows: [] })) });
			},
			"POST /api/v2/projects/p/branches/br/roles/app_reader/reset_password":
				() => json({ role: { name: "app_reader", password: "npg_x" } }),
		});
		const { data } = await neon.postgres.roles.create(input);
		expect(data?.password).toBe("npg_x");
		expect(calls.slice(-3)).toEqual([
			"POST /sql",
			"POST /api/v2/projects/p/branches/br/roles/app_reader/reset_password",
			"POST /sql",
		]);
		const sql = requests.filter((request) => request.url.endsWith("/sql"));
		expect((await sqlStatements(sql[0]))[0]).toMatch(
			/^CREATE ROLE "app_reader" NOLOGIN PASSWORD '[0-9a-f]{64}'$/,
		);
		expect(await sqlStatements(sql[1])).toEqual([
			'ALTER ROLE "app_reader" LOGIN',
		]);
	});

	it("says the role cannot log in when the password reset fails after commit", async () => {
		const { neon, calls } = scopedClient({
			...preflight,
			"POST /sql": () =>
				json({
					results: Array.from({ length: 5 }, () => ({ rows: [] })),
				}),
			"POST /api/v2/projects/p/branches/br/roles/app_reader/reset_password":
				() => json({ message: "internal error" }, 500),
		});
		const { error } = await neon.postgres.roles.create(input);
		expect(error).toBeInstanceOf(NeonClientError);
		expect(error?.message).toContain(
			'Role "app_reader" was created with read_only access but cannot log in',
		);
		expect(error?.message).toContain("roles.delete");
		expect(calls.at(-1)).toBe(
			"POST /api/v2/projects/p/branches/br/roles/app_reader/reset_password",
		);
	});

	it("sends the SQL to the region's api host without the API key or redirects", async () => {
		const { neon, requests } = scopedClient({
			...preflight,
			"POST /sql": () => json({ message: "boom", code: "42501" }, 400),
		});
		const { error } = await neon.postgres.roles.create(input);
		expect(error?.message).toContain("nothing was changed. Postgres: boom");
		const sql = requests.find((request) => request.url.endsWith("/sql"));
		expect(sql?.url).toBe("https://api.c-1.us-east-2.aws.neon.tech/sql");
		expect(sql?.headers.get("authorization")).toBeNull();
		expect(sql?.redirect).toBe("error");
		expect(sql?.headers.get("neon-connection-string")).toContain(
			"neondb_owner",
		);
	});
});

describe("roles.update", () => {
	it("sends PATCH with role.type and forwards idempotencyKey only when given", async () => {
		let call = 0;
		const { neon, requests } = scopedClient({
			"PATCH /api/v2/projects/p/branches/br/roles/app": () => {
				call += 1;
				return call === 1
					? json({
							role: {
								name: "app",
								authentication_method: "oidc",
							},
						})
					: json({
							role: {
								name: "app",
								authentication_method: "password",
								password: "npg_new_password",
							},
						});
			},
		});

		const first = await neon.postgres.roles.update(
			{ projectId: "p", branchId: "br", roleName: "app", type: "oidc" },
			{ waitForReadiness: false },
		);
		const key = "550e8400-e29b-41d4-a716-446655440000";
		const second = await neon.postgres.roles.update(
			{
				projectId: "p",
				branchId: "br",
				roleName: "app",
				type: "password",
				idempotencyKey: key,
			},
			{ waitForReadiness: false },
		);

		expect(first.data).toEqual({
			name: "app",
			authentication_method: "oidc",
		});
		expect(second.data).toEqual({
			name: "app",
			authentication_method: "password",
			password: "npg_new_password",
		});
		expect(requests[0]?.headers.get("x-neon-idempotency-key")).toBeNull();
		expect(await requests[0]?.clone().json()).toEqual({
			role: { type: "oidc" },
		});
		expect(requests[1]?.headers.get("x-neon-idempotency-key")).toBe(key);
		expect(await requests[1]?.clone().json()).toEqual({
			role: { type: "password" },
		});
	});
});
