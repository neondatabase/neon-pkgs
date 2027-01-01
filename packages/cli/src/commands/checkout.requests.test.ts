import { fork } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import emocks from "emocks";
import express, { type RequestHandler } from "express";
import prompts from "prompts";
import { afterEach, describe, expect, test, vi } from "vitest";
import { getApiClient } from "../api.js";
import { clearAuthContext, setAuthContext } from "../auth_context.js";
import { readEnvFile } from "../env_file.js";
import { handler } from "./checkout.js";

const dirs: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
	clearAuthContext();
	for (const server of servers.splice(0)) {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
	for (const dir of dirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

/**
 * The `main` mocks plus what the shared fixtures lack for the bundled env pull: compute
 * settings, empty Preview listings, one database and role, and connection URIs.
 */
const startServer = async (
	seen: string[],
	...before: RequestHandler[]
): Promise<string> => {
	const app = express();
	app.use((req, _res, next) => {
		seen.push(`${req.method} ${req.path}`);
		next();
	});
	for (const handler of before) app.use(handler);
	app.get("/projects/test/endpoints", (_req, res) => {
		res.send({
			endpoints: [
				{
					id: "ep-sunny-123456",
					branch_id: "br-sunny-branch-123456",
					type: "read_write",
					autoscaling_limit_min_cu: 0.25,
					autoscaling_limit_max_cu: 2,
					suspend_timeout_seconds: 0,
				},
			],
		});
	});
	app.get(
		/^\/projects\/test\/branches\/br-sunny-branch-123456\/(buckets|functions|credentials)$/,
		(req, res) => {
			res.send({ [req.params[0] ?? ""]: [] });
		},
	);
	app.get(
		"/projects/test/branches/br-sunny-branch-123456/databases",
		(_req, res) => {
			res.send({
				databases: [{ name: "neondb", owner_name: "neondb_owner" }],
			});
		},
	);
	app.get(
		"/projects/test/branches/br-sunny-branch-123456/realtime",
		(_req, res) => {
			res.send({ enabled: false, pending: false });
		},
	);
	app.get(
		"/projects/test/branches/br-sunny-branch-123456/roles",
		(_req, res) => {
			res.send({ roles: [{ name: "neondb_owner" }] });
		},
	);
	app.get("/projects/test/connection_uri", (req, res) => {
		const host =
			req.query.pooled === "true" ? "ep-sunny-pooler" : "ep-sunny";
		res.send({ uri: `postgresql://neondb_owner:pw@${host}.test/neondb` });
	});
	app.use(
		"/",
		emocks(join(process.cwd(), "mocks", "main"), {
			"404": (_req, res) =>
				res.status(404).send({ message: "Not Found" }),
		}),
	);
	const server = await new Promise<Server>((resolve) => {
		const s = app.listen(0, () => resolve(s));
	});
	servers.push(server);
	return `http://localhost:${(server.address() as AddressInfo).port}`;
};

const checkoutDir = () => {
	const dir = mkdtempSync(join(tmpdir(), "neonctl-checkout-requests-"));
	dirs.push(dir);
	writeFileSync(
		join(dir, ".neon"),
		JSON.stringify({ projectId: "test", branch: "main" }),
	);
	return dir;
};

/** Checks out `test_branch` from a directory linked to project `test` with no org pinned. */
const runCheckout = (
	apiHost: string,
	extra: string[] = [],
	dir = checkoutDir(),
): Promise<{ code: number | null; stderr: string; dir: string }> => {
	const contextFile = join(dir, ".neon");
	return new Promise((resolve, reject) => {
		const cp = fork(
			join(process.cwd(), "./dist/index.js"),
			[
				"--api-host",
				apiHost,
				"--api-key",
				"test-key",
				"--no-analytics",
				"--context-file",
				contextFile,
				"checkout",
				"test_branch",
				...extra,
			],
			{
				stdio: "pipe",
				cwd: dir,
				env: { PATH: process.env.PATH, CI: "true" },
			},
		);
		let stderr = "";
		cp.stderr?.on("data", (data: Buffer) => {
			stderr += data.toString();
		});
		cp.on("error", reject);
		cp.on("close", (code) => resolve({ code, stderr, dir }));
	});
};

const branchPath = "/projects/test/branches/br-sunny-branch-123456";
const withBucket: RequestHandler = (req, res, next) => {
	if (req.path === `${branchPath}/buckets`) {
		res.send({ buckets: [{ name: "uploads" }] });
	} else if (req.path === `${branchPath}/storage`) {
		res.send({
			s3_endpoint: "https://br-sunny-branch-123456.storage.test",
			region: "us-east-1",
			force_path_style: true,
		});
	} else next();
};

const withBranch = (existing: boolean): RequestHandler => {
	const parent = { id: "br-main-branch-123456", name: "main", default: true };
	const branch = {
		id: "br-sunny-branch-123456",
		name: "test_branch",
		parent_id: parent.id,
	};
	return (req, res, next) => {
		if (req.path !== "/projects/test/branches") return next();
		if (req.method === "POST") {
			existing = true;
			res.send({ branch, endpoints: [], operations: [] });
		} else {
			res.send({ branches: existing ? [parent, branch] : [parent] });
		}
	};
};

describe("checkout requests", () => {
	test.each(
		[true, false].flatMap((envPull) => [
			{ envPull, existing: false, complete: true },
			{ envPull, existing: false, complete: false },
			{ envPull, existing: true, complete: true },
		]),
	)("uses --env only on creation (existing: $existing, pull: $envPull, complete pair: $complete)", async ({
		envPull,
		existing,
		complete,
	}) => {
		const dir = checkoutDir();
		const app = crypto.randomUUID();
		const secret = crypto.randomUUID();
		const fallback = crypto.randomUUID();
		const readable = crypto.randomUUID();
		writeFileSync(
			join(dir, ".env.staging"),
			`AWS_ACCESS_KEY_ID=${app}\n${complete ? `AWS_SECRET_ACCESS_KEY=${secret}\n` : ""}`,
		);
		writeFileSync(
			join(dir, "neon.ts"),
			`
			import { writeFileSync } from "node:fs";
			export default {
				buckets: { uploads: {} },
				experimental: { hooks: { checkout: { after({ env }) {
					writeFileSync("hook", JSON.stringify(env.storage));
				} } } },
			};`,
		);
		const seen: string[] = [];
		const path = `${branchPath}/credentials`;
		const apiHost = await startServer(
			seen,
			withBranch(existing),
			withBucket,
			(req, res, next) => {
				switch (req.path) {
					case path:
						return res.send({
							credentials: [app, fallback].map((id) => ({
								token_id: id,
								token_id_short: id.slice(0, 12),
								name:
									id === app
										? "app"
										: "Default object storage credential",
								scopes: ["storage:read", "storage:write"],
								principal_type: "user",
								created_at: "2026-01-01T00:00:00Z",
							})),
						});
					case `${path}/${app}/reveal`:
						return res
							.status(409)
							.send({ message: "secret unavailable" });
					case `${path}/${fallback}/reveal`:
						return res.send({
							token_id: fallback,
							api_token: crypto.randomUUID(),
							s3_secret_access_key: readable,
						});
					default:
						next();
				}
			},
		);
		const cwd = process.cwd();
		const stdin = process.stdin.isTTY;
		const stdout = process.stdout.isTTY;
		const apiKey = crypto.randomUUID();
		try {
			process.chdir(dir);
			vi.stubEnv("CI", "false");
			vi.stubEnv("AWS_ACCESS_KEY_ID", undefined);
			vi.stubEnv("AWS_SECRET_ACCESS_KEY", crypto.randomUUID());
			if (!existing) {
				process.stdin.isTTY = process.stdout.isTTY = true;
				prompts.inject([true]);
			}
			await handler({
				apiClient: getApiClient({ apiKey, apiHost }),
				apiKey,
				apiHost,
				output: "table",
				contextFile: join(dir, ".neon"),
				projectId: "test",
				id: "test_branch",
				create: existing,
				env: ".env.staging",
				envPull,
			});
		} finally {
			process.chdir(cwd);
			process.stdin.isTTY = stdin;
			process.stdout.isTTY = stdout;
			vi.unstubAllEnvs();
		}
		const useFile = !existing && complete;
		const accessKeyId = useFile ? app : fallback;
		const secretAccessKey = useFile ? secret : readable;
		expect(
			JSON.parse(readFileSync(join(dir, "hook"), "utf8")),
		).toMatchObject({ accessKeyId, secretAccessKey });
		const target = join(dir, ".env.local");
		if (envPull) {
			expect(readEnvFile(target)).toMatchObject({
				AWS_ACCESS_KEY_ID: accessKeyId,
				AWS_SECRET_ACCESS_KEY: secretAccessKey,
			});
		} else {
			expect(existsSync(target)).toBe(false);
		}
		expect(seen.includes("POST /projects/test/branches")).toBe(!existing);
		expect(seen).not.toContain(`POST ${path}`);
	});

	test("--create runs both after hooks once with Postgres and issues nothing when the pull cannot write", async () => {
		const seen: string[] = [];
		const dir = checkoutDir();
		writeFileSync(
			join(dir, "neon.ts"),
			`
			import { appendFileSync } from "node:fs";
			const record = name => ({ env }) => appendFileSync("hooks", JSON.stringify([
				name, Boolean(env.postgres.databaseUrl), Boolean(env.storage), Boolean(env.aiGateway)
			]) + "\\n");
			export default {
				buckets: { uploads: {} },
				aiGateway: true,
				envFiles: ["missing/.env"],
				experimental: { hooks: {
					create: { after: record("create") },
					checkout: { after: record("checkout") },
				} },
			};`,
		);
		const apiHost = await startServer(seen, withBucket, withBranch(false));

		const result = await runCheckout(apiHost, ["--create"], dir);

		expect(result.code, result.stderr).toBe(0);
		expect(result.stderr).toContain("missing/.env");
		expect(result.stderr).toContain(
			"The after hook runs without Object Storage variables",
		);
		expect(result.stderr).toContain(
			"The after hook runs without AI Gateway variables",
		);
		expect(
			readFileSync(join(dir, "hooks"), "utf8").trim().split("\n").sort(),
		).toEqual([
			'["checkout",true,false,false]',
			'["create",true,false,false]',
		]);
		expect(seen).not.toContain(`POST ${branchPath}/credentials`);
	});

	test("checkout.after receives an independently rotated gateway token with separate defaults", async () => {
		const seen: string[] = [];
		const dir = checkoutDir();
		writeFileSync(
			join(dir, "neon.ts"),
			`
			import { writeFileSync } from "node:fs";
			export default {
				buckets: { uploads: {} },
				aiGateway: true,
				experimental: { hooks: { checkout: { after({ env }) {
					writeFileSync("gateway", env.aiGateway.apiKey);
				} } } },
			};`,
		);
		const path = `${branchPath}/credentials`;
		const storage = crypto.randomUUID();
		let gateway: string;
		const apiHost = await startServer(
			seen,
			withBucket,
			(req, res, next) => {
				switch (req.path) {
					case path:
						return res.send({
							credentials: ["storage", "gateway"].map((id) => ({
								token_id: id,
								token_id_short: id,
								name:
									id === "storage"
										? "Default object storage credential"
										: "Default AI gateway credential",
								scopes:
									id === "storage"
										? ["storage:read", "storage:write"]
										: ["ai_gateway:invoke"],
								principal_type: "user",
								created_at: "2026-01-01T00:00:00Z",
							})),
						});
					case `${path}/storage/reveal`:
						return res.send({
							token_id: "storage",
							api_token: "unused",
							s3_secret_access_key: storage,
						});
					case `${path}/gateway/reveal`:
						return res.send({
							token_id: "gateway",
							api_token: gateway,
							s3_secret_access_key: "unused",
						});
					default:
						next();
				}
			},
		);

		for (let i = 0; i < 2; i++) {
			gateway = ["nt", "live", "gateway", crypto.randomUUID()].join("_");
			const result = await runCheckout(apiHost, [], dir);
			expect(result.code, result.stderr).toBe(0);
			const file = readEnvFile(join(dir, ".env.local"));
			expect(file.AWS_SECRET_ACCESS_KEY).toBe(storage);
			expect(file.NEON_AI_GATEWAY_TOKEN).toBe(gateway);
			expect(readFileSync(join(dir, "gateway"), "utf8")).toBe(gateway);
		}
		expect(seen).not.toContain(`POST ${path}`);
	});

	test("reads the project while it lists branches", async () => {
		const seen: string[] = [];
		let projectReadDuringListing = false;
		// Hold the branch listing until the project read arrives; checking out sequentially
		// would never send it, so the listing is released after a bound and the test fails.
		const apiHost = await startServer(seen, async (req, _res, next) => {
			if (
				req.method === "GET" &&
				req.path === "/projects/test/branches"
			) {
				for (let i = 0; i < 100; i++) {
					if (seen.includes("GET /projects/test")) {
						projectReadDuringListing = true;
						break;
					}
					await new Promise((resolve) => setTimeout(resolve, 10));
				}
			}
			next();
		});

		const result = await runCheckout(apiHost, ["--no-env-pull"]);

		expect(result.code).toBe(0);
		expect(projectReadDuringListing).toBe(true);
	});

	test("writes the env file without listing branches again to resolve the checked-out branch", async () => {
		const seen: string[] = [];
		const apiHost = await startServer(seen);

		const result = await runCheckout(apiHost);

		expect(result.code).toBe(0);
		expect(result.stderr).not.toContain("pulling its Neon env vars failed");
		expect(readFileSync(join(result.dir, ".env.local"), "utf8")).toMatch(
			/^DATABASE_URL=/m,
		);
		// Checkout's listing and the env pull's branch read-back; the pull reuses checkout's
		// resolved branch instead of listing a third time.
		expect(
			seen.filter((r) => r === "GET /projects/test/branches"),
		).toHaveLength(2);
	});

	test("on Claimable Neon, reads the project only after the branch resolves", async () => {
		setAuthContext({ source: "claimable", configDir: "" });
		const dir = mkdtempSync(join(tmpdir(), "neonctl-checkout-claimable-"));
		dirs.push(dir);
		const started: string[] = [];
		let releaseBranches: () => void = () => undefined;
		const branchesHeld = new Promise<void>((resolve) => {
			releaseBranches = resolve;
		});
		const apiClient = {
			listProjectBranches: async () => {
				started.push("branches");
				await branchesHeld;
				return {
					data: {
						branches: [
							{ id: "br-dev-123456", name: "dev", default: true },
						],
					},
				};
			},
			getProject: async () => {
				started.push("project");
				return { data: { project: { id: "test", org_id: "org-1" } } };
			},
		};

		const checkedOut = handler({
			apiClient: apiClient as never,
			apiKey: "test-key",
			apiHost: "https://console.neon.tech/api/v2",
			output: "yaml",
			contextFile: join(dir, ".neon"),
			projectId: "test",
			id: "dev",
			envPull: false,
		});
		await new Promise((resolve) => setImmediate(resolve));
		expect(started).toEqual(["branches"]);

		releaseBranches();
		await checkedOut;
		expect(started).toEqual(["branches", "project"]);
	});
});
