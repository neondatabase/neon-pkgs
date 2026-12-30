import { mkdtempSync, writeFileSync } from "node:fs";
import {
	createServer,
	type IncomingMessage,
	type Server,
	type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Analytics } from "@segment/analytics-node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadEnvFileIntoProcess } from "./env_file.js";

// The account lookup runs alongside the command. These tests drive the real Segment client
// against a local collector and a local API whose /auth and /users/me answers are held, so
// they can check what the command waits for and what each event carries.

type SegmentEvent = {
	type: string;
	event?: string;
	userId?: string;
	anonymousId?: string;
	properties?: Record<string, unknown>;
};

const listen = async (
	handler: (req: IncomingMessage, res: ServerResponse) => void,
) => {
	const server: Server = createServer(handler);
	await new Promise<void>((resolve) =>
		server.listen(0, "127.0.0.1", resolve),
	);
	return {
		url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		close: async () => {
			server.closeAllConnections();
			await new Promise((resolve) => server.close(resolve));
		},
	};
};

const readBody = (req: IncomingMessage) =>
	new Promise<string>((resolve) => {
		let body = "";
		req.on("data", (chunk) => {
			body += chunk;
		});
		req.on("end", () => resolve(body));
	});

const json = (res: ServerResponse, body: unknown) => {
	res.writeHead(200, { "content-type": "application/json" });
	res.end(JSON.stringify(body));
};

let events: SegmentEvent[];
let collector: Awaited<ReturnType<typeof listen>>;

beforeEach(async () => {
	vi.resetModules();
	// The anonymous id isn't stored in CI, which is where this suite runs.
	vi.stubEnv("CI", "");
	events = [];
	collector = await listen(async (req, res) => {
		const body = JSON.parse(await readBody(req)) as {
			batch: SegmentEvent[];
		};
		events.push(...body.batch);
		json(res, {});
	});
});

afterEach(async () => {
	vi.unstubAllEnvs();
	await collector.close();
});

/** Fresh module state per test: the analytics client, queue, and auth context are singletons. */
const setup = async (apiUrl: string) => {
	const analytics = await import("./analytics.js");
	const { getOrCreateAnonymousId } = await import("./anonymous_id.js");
	const { setAuthContext } = await import("./auth_context.js");
	const configDir = mkdtempSync(join(tmpdir(), "neon-analytics-"));
	const anonymousId = getOrCreateAnonymousId(configDir);
	expect(anonymousId).toBeDefined();
	analytics.useAnalyticsClientForTests(
		new Analytics({ writeKey: "test", host: collector.url }),
		anonymousId,
	);
	setAuthContext({ source: "api-key", apiKeyFrom: "flag", configDir });
	const args = {
		analytics: true,
		apiKey: "test-key",
		apiHost: apiUrl,
		configDir,
		_: ["projects", "list"],
		output: "json",
	};
	return { analytics, args, anonymousId };
};

const sent = () => events.map((e) => (e.type === "track" ? e.event : e.type));

it("keeps the invocation environment when a command loads dotenv", async () => {
	const { analytics, args } = await setup(collector.url);
	const command = { ...args, _: ["config", "plan"], apiKey: undefined };
	const file = join(args.configDir, ".env");
	writeFileSync(
		file,
		"AI_AGENT=sample-user\nCI=true\nGITHUB_REPOSITORY=example/app\nNEON_REFERRER=from-app\n",
	);
	const env = process.env;
	try {
		process.env = { GITHUB_RUN_ID: "123" };
		analytics.analyticsMiddleware(command);
		expect(loadEnvFileIntoProcess(file)).toHaveLength(4);
		analytics.trackCommandSuccess(command);
	} finally {
		process.env = env;
	}
	await analytics.closeAnalytics();

	expect(sent()).toEqual(["identify", "CLI Started", "cli_command_success"]);
	const started = events[1].properties;
	expect(started).toMatchObject({
		ci: false,
		githubEnvVars: { GITHUB_RUN_ID: "123" },
	});
	expect(started).not.toHaveProperty("agent");
	expect(started).not.toHaveProperty("referrer");
	const success = events[2].properties;
	expect(success?.agent).toEqual(started?.agent);
	expect(success?.ci).toEqual(started?.ci);
	expect(success?.githubEnvVars).toEqual(started?.githubEnvVars);
	expect(success?.referrer).toEqual(started?.referrer);
});

describe("analytics account lookup", () => {
	it("lets the command run while /auth is pending and attributes every event", async () => {
		let releaseAuth: (() => void) | undefined;
		const api = await listen((req, res) => {
			if (req.url?.startsWith("/auth")) {
				releaseAuth = () =>
					json(res, {
						account_id: "acct-1",
						auth_method: "api_key_user",
						auth_data: "key-1",
					});
			} else if (req.url?.startsWith("/users/me")) {
				json(res, { id: "user-1" });
			}
		});
		try {
			const { analytics, args, anonymousId } = await setup(api.url);

			expect(analytics.analyticsMiddleware(args)).toBeUndefined();
			analytics.trackEvent("command_step", { step: 1 });
			analytics.trackCommandSuccess(args);
			await vi.waitFor(() => expect(releaseAuth).toBeDefined());
			expect(events).toEqual([]);

			releaseAuth?.();
			await analytics.closeAnalytics();

			expect(sent()).toEqual([
				"identify",
				"CLI Started",
				"command_step",
				"cli_command_success",
			]);
			// Once the user is known, every event carries both ids so they can be linked.
			for (const event of events) {
				expect(event.userId).toBe("user-1");
				expect(event.anonymousId).toBe(anonymousId);
			}
			expect(events.at(-1)?.properties).toMatchObject({
				accountId: "acct-1",
				authMethod: "api_key_user",
				authData: "key-1",
			});
		} finally {
			await api.close();
		}
	});

	it("sends the installed skills on cli_command_success", async () => {
		const api = await listen((req, res) => {
			if (req.url?.startsWith("/auth")) {
				json(res, { account_id: "acct-1", auth_method: "api_key_org" });
			}
		});
		try {
			const { analytics, args } = await setup(api.url);
			const { readSkillsTelemetry } = await import(
				"./skills/freshness.js"
			);
			const home = mkdtempSync(join(tmpdir(), "neon-analytics-home-"));
			const cwd = mkdtempSync(join(tmpdir(), "neon-analytics-cwd-"));
			writeFileSync(
				join(cwd, "skills-lock.json"),
				JSON.stringify({
					version: 1,
					skills: {
						neon: {
							source: "neondatabase/agent-skills",
							skillPath: "skills/neon/SKILL.md",
							computedHash: "c".repeat(64),
						},
					},
				}),
			);
			vi.stubEnv("XDG_STATE_HOME", home);

			analytics.analyticsMiddleware(args);
			const skills = readSkillsTelemetry({
				configDir: args.configDir,
				cwd,
			});
			expect(skills).toBeDefined();
			if (skills !== undefined) {
				analytics.recordCommandSuccessExtras({ skills });
			}
			analytics.trackCommandSuccess(args);
			await analytics.closeAnalytics();

			expect(events.at(-1)?.properties?.skills).toEqual({
				checkedAt: null,
				global: { installed: false },
				project: {
					installed: true,
					skills: { neon: { hash: "c".repeat(64), outdated: null } },
				},
			});
		} finally {
			await api.close();
		}
	});

	it("stops waiting for a hung /auth and sends what it knows", async () => {
		let authClosed = false;
		const api = await listen((req, res) => {
			res.on("close", () => {
				authClosed = true;
			});
		});
		try {
			const { analytics, args, anonymousId } = await setup(api.url);

			analytics.analyticsMiddleware(args);
			analytics.trackCommandSuccess(args);
			const started = Date.now();
			await analytics.closeAnalytics();

			expect(Date.now() - started).toBeLessThan(3000);
			expect(authClosed).toBe(true);
			expect(sent()).toEqual([
				"identify",
				"CLI Started",
				"cli_command_success",
			]);
			// No user was resolved: the shared anonymous user, with this installation's id.
			for (const event of events) {
				expect(event.userId).toBe("anonymous");
				expect(event.anonymousId).toBe(anonymousId);
			}
		} finally {
			await api.close();
		}
	});

	it("keeps the /auth account fields when /users/me hangs", async () => {
		let usersMeClosed = false;
		const api = await listen((req, res) => {
			if (req.url?.startsWith("/auth")) {
				json(res, {
					account_id: "acct-2",
					auth_method: "api_key_user",
				});
			} else {
				res.on("close", () => {
					usersMeClosed = true;
				});
			}
		});
		try {
			const { analytics, args, anonymousId } = await setup(api.url);

			analytics.analyticsMiddleware(args);
			analytics.trackCommandSuccess(args);
			await analytics.closeAnalytics();

			expect(usersMeClosed).toBe(true);
			expect(events.at(-1)?.properties).toMatchObject({
				accountId: "acct-2",
				authMethod: "api_key_user",
			});
			expect(events.at(-1)?.userId).toBe("anonymous");
			expect(events.at(-1)?.anonymousId).toBe(anonymousId);
		} finally {
			await api.close();
		}
	});

	it("shares one close and keeps a caller's total timeout", async () => {
		const api = await listen(() => {});
		try {
			const { analytics, args } = await setup(api.url);

			analytics.analyticsMiddleware(args);
			const first = analytics.closeAnalytics({ timeout: 300 });
			const second = analytics.closeAnalytics();
			expect(second).toBe(first);
			const started = Date.now();
			await first;
			expect(Date.now() - started).toBeLessThan(500);
			// The close promise is bounded; delivery of what was flushed can finish after it.
			await vi.waitFor(() =>
				expect(sent()).toEqual(["identify", "CLI Started"]),
			);
		} finally {
			await api.close();
		}
	});

	it("keeps the timeout while a rejected token waits to be sent again", async () => {
		let requests = 0;
		const api = await listen((_req, res) => {
			requests += 1;
			res.writeHead(401, { "content-type": "application/json" });
			res.end(JSON.stringify({ message: "Unauthorized" }));
		});
		try {
			const { analytics, args } = await setup(api.url);

			analytics.analyticsMiddleware(args);
			await vi.waitFor(() => expect(requests).toBe(1));
			const started = Date.now();
			await analytics.closeAnalytics({ timeout: 300 });

			expect(Date.now() - started).toBeLessThan(500);
			expect(requests).toBe(1);
		} finally {
			await api.close();
		}
	});

	it("keeps each retry attempt's attribution when an earlier lookup finishes last", async () => {
		let releaseFirst: (() => void) | undefined;
		let secondDone = false;
		const api = await listen((req, res) => {
			const key = req.headers.authorization?.replace("Bearer ", "");
			const answer = () =>
				req.url?.startsWith("/auth")
					? json(res, {
							account_id: `acct-${key}`,
							auth_method: "api_key_user",
							auth_data: key,
						})
					: json(res, { id: `user-${key}` });
			if (key === "a" && req.url?.startsWith("/auth")) {
				releaseFirst = answer;
			} else {
				answer();
				if (key === "b" && req.url?.startsWith("/users/me")) {
					secondDone = true;
				}
			}
		});
		try {
			const { analytics, args, anonymousId } = await setup(api.url);

			analytics.analyticsMiddleware({ ...args, apiKey: "a" });
			vi.stubEnv("CI", "true");
			analytics.sendError(new Error("token expired"), "AUTH_FAILED");
			await vi.waitFor(() => expect(releaseFirst).toBeDefined());
			analytics.analyticsMiddleware({ ...args, apiKey: "b" });
			analytics.trackCommandSuccess(args);
			// The retry's lookup finishes first; the stale one answers last.
			await vi.waitFor(() => expect(secondDone).toBe(true));
			releaseFirst?.();
			await analytics.closeAnalytics();

			expect(events.map((e) => [e.event ?? e.type, e.userId])).toEqual([
				["identify", "user-a"],
				["CLI Started", "user-a"],
				["CLI Error", "user-a"],
				["identify", "user-b"],
				["CLI Started", "user-b"],
				["cli_command_success", "user-b"],
			]);
			for (const event of events.filter((e) => e.type === "track")) {
				expect(event.properties?.ci).toBe(false);
			}
			expect(events[2].properties).not.toHaveProperty("githubEnvVars");
			for (const event of events) {
				expect(event.anonymousId).toBe(anonymousId);
			}
			expect(events.at(-1)?.properties).toMatchObject({
				accountId: "acct-b",
				authData: "b",
			});
		} finally {
			await api.close();
		}
	});
});

describe("CLI Error payload", () => {
	it("sends the error code with the profile names replaced", async () => {
		const { analytics, args } = await setup("http://127.0.0.1:1");
		const { resolveApiKeyFromEnv } = await import("./utils/middlewares.js");
		const removing = {
			...args,
			_: ["profile", "remove"],
			name: "acme-prod",
		};
		resolveApiKeyFromEnv(removing);
		analytics.initAnalyticsClientMiddleware(removing);

		analytics.sendError(
			new Error(
				'Unknown profile "acme-prod". Known profiles: DEFAULT, bob. Create it with `neon profile create acme-prod`.',
			),
			"UNKNOWN_ERROR",
		);
		await analytics.closeAnalytics();

		const error = events.find((event) => event.event === "CLI Error");
		expect(error?.properties).toMatchObject({
			errCode: "UNKNOWN_ERROR",
			message:
				'Unknown profile "<redacted profile>". Known profiles: <redacted profiles>. Create it with `neon profile create <redacted profile>`.',
		});
		expect(error?.properties?.stack).toMatch(
			/^Error: Unknown profile "<redacted profile>"\. Known profiles: <redacted profiles>\./,
		);
		expect(JSON.stringify(events)).not.toMatch(/acme-prod|\bbob\b/);
	});
});

describe("CLI Error command", () => {
	it("names the matched command and leaves it out when none matched", async () => {
		const { analytics, args } = await setup("http://127.0.0.1:1");
		analytics.initAnalyticsClientMiddleware(args);

		analytics.sendError(
			new Error("Unknown command: foo"),
			"UNKNOWN_COMMAND",
		);
		analytics.recordCommand(() => ["branches", "get"]);
		analytics.recordCommand(() => {
			throw new Error("yargs changed");
		});
		analytics.sendError(new Error("boom"), "UNKNOWN_ERROR");
		await analytics.closeAnalytics();

		const errors = events.filter((event) => event.event === "CLI Error");
		expect(errors.map(({ properties }) => properties?.command)).toEqual([
			undefined,
			"branches get",
		]);
	});
});

describe("referrer attribution lifecycle", () => {
	it("attaches referrer to CLI Started, cli_init_start, cli_init_end, and cli_command_success", async () => {
		const api = await listen((req, res) => {
			if (req.url?.startsWith("/auth")) {
				json(res, {
					account_id: "acct-1",
					auth_method: "api_key_user",
					auth_data: "key-1",
				});
			} else if (req.url?.startsWith("/users/me")) {
				json(res, { id: "user-1" });
			}
		});
		try {
			const { analytics, args } = await setup(api.url);
			const initArgs = { ...args, _: ["init"], referrer: "pglite" };

			analytics.analyticsMiddleware(initArgs);
			analytics.trackEvent("cli_init_start", {
				init_run_id: "run-1",
			});
			analytics.trackEvent("cli_init_end", {
				init_run_id: "run-1",
				outcome: "success",
			});
			analytics.trackCommandSuccess(initArgs);
			await analytics.closeAnalytics();

			const tracked = events.filter((e) => e.type === "track");
			expect(tracked.map((e) => e.event)).toEqual([
				"CLI Started",
				"cli_init_start",
				"cli_init_end",
				"cli_command_success",
			]);
			for (const event of tracked) {
				expect(event.properties?.referrer).toBe("pglite");
			}
		} finally {
			await api.close();
		}
	});
});
