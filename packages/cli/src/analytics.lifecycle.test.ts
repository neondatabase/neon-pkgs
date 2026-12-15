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

	it("resolves userId and accountId after an in-handler sign-in during init", async () => {
		const api = await listen((req, res) => {
			if (req.url?.startsWith("/auth")) {
				json(res, {
					account_id: "acct-new",
					auth_method: "oauth",
					auth_data: "tok-1",
				});
			} else if (req.url?.startsWith("/users/me")) {
				json(res, { id: "user-new" });
			}
		});
		try {
			const analytics = await import("./analytics.js");
			const { getOrCreateAnonymousId } = await import(
				"./anonymous_id.js"
			);
			const { clearAuthContext, setAuthContext } = await import(
				"./auth_context.js"
			);
			clearAuthContext();
			const configDir = mkdtempSync(
				join(tmpdir(), "neon-analytics-init-"),
			);
			const anonymousId = getOrCreateAnonymousId(configDir);
			analytics.useAnalyticsClientForTests(
				new Analytics({ writeKey: "test", host: collector.url }),
				anonymousId,
			);

			const initArgs = {
				analytics: true,
				apiHost: api.url,
				configDir,
				_: ["init"],
				output: "table",
				referrer: "pglite",
			};

			analytics.analyticsMiddleware(initArgs);
			analytics.trackEvent("cli_init_start", {
				init_run_id: "run-new",
			});

			// Simulate OAuth sign-in completing inside the `init` handler.
			const credPath = join(configDir, "credentials.json");
			writeFileSync(
				credPath,
				JSON.stringify({
					access_token: "oauth-token",
					refresh_token: "refresh-token",
					user_id: "user-new",
				}),
			);
			setAuthContext({
				source: "stored-credentials",
				configDir,
				profile: "DEFAULT",
				storage: "file",
				credentialsPath: credPath,
				accessToken: "oauth-token",
				refreshed: true,
			});
			analytics.refreshAnalyticsAttribution({
				apiKey: "oauth-token",
				apiHost: api.url,
				configDir,
			});

			analytics.trackEvent("cli_init_end", {
				init_run_id: "run-new",
				outcome: "success",
			});
			analytics.trackCommandSuccess(initArgs);
			await analytics.closeAnalytics();

			const started = events.find((e) => e.event === "CLI Started");
			const initStart = events.find((e) => e.event === "cli_init_start");
			const initEnd = events.find((e) => e.event === "cli_init_end");
			const success = events.find(
				(e) => e.event === "cli_command_success",
			);
			const identified = events.filter(
				(e) => e.type === "identify" && e.userId === "user-new",
			);

			expect(started?.userId).toBe("anonymous");
			expect(started?.properties?.referrer).toBe("pglite");
			expect(initStart?.properties?.referrer).toBe("pglite");
			expect(identified).toHaveLength(1);
			expect(identified[0]?.anonymousId).toBe(anonymousId);
			expect(initEnd?.userId).toBe("user-new");
			expect(initEnd?.properties?.referrer).toBe("pglite");
			expect(success?.userId).toBe("user-new");
			expect(success?.anonymousId).toBe(anonymousId);
			expect(success?.properties).toMatchObject({
				referrer: "pglite",
				accountId: "acct-new",
				authMethod: "oauth",
			});
		} finally {
			await api.close();
		}
	});

	it("does not re-attribute profile commands on refreshAnalyticsAttribution", async () => {
		let authCalls = 0;
		const api = await listen((req, res) => {
			authCalls += 1;
			if (req.url?.startsWith("/auth")) {
				json(res, {
					account_id: "acct-other",
					auth_method: "api_key_user",
				});
			}
		});
		try {
			const analytics = await import("./analytics.js");
			const { clearAuthContext, setAuthContext } = await import(
				"./auth_context.js"
			);
			clearAuthContext();
			const configDir = mkdtempSync(
				join(tmpdir(), "neon-analytics-profile-"),
			);
			analytics.useAnalyticsClientForTests(
				new Analytics({ writeKey: "test", host: collector.url }),
				"anon-profile",
			);

			const profileArgs = {
				analytics: true,
				apiHost: api.url,
				configDir,
				_: ["profile", "create"],
			};
			analytics.analyticsMiddleware(profileArgs);
			setAuthContext({
				source: "profile-api-key",
				configDir,
				profile: "work",
			});
			analytics.refreshAnalyticsAttribution({
				apiKey: "work-key",
				apiHost: api.url,
				configDir,
			});
			analytics.trackCommandSuccess(profileArgs);
			await analytics.closeAnalytics();

			expect(authCalls).toBe(0);
			expect(events.at(-1)?.userId).toBe("anonymous");
		} finally {
			await api.close();
		}
	});

	it("overrides the DEFAULT-file guess when login signs in to another profile", async () => {
		const api = await listen((req, res) => {
			if (req.url?.startsWith("/auth")) {
				json(res, {
					account_id: "acct-work",
					auth_method: "oauth",
					auth_data: "work-tok",
				});
			}
		});
		try {
			const analytics = await import("./analytics.js");
			const { clearAuthContext, setAuthContext } = await import(
				"./auth_context.js"
			);
			clearAuthContext();
			const configDir = mkdtempSync(
				join(tmpdir(), "neon-analytics-login-"),
			);
			writeFileSync(
				join(configDir, "credentials.json"),
				JSON.stringify({
					access_token: "default-tok",
					refresh_token: "default-refresh",
					user_id: "user-default",
				}),
			);
			analytics.useAnalyticsClientForTests(
				new Analytics({ writeKey: "test", host: collector.url }),
				"anon-login",
			);

			const loginArgs = {
				analytics: true,
				apiHost: api.url,
				configDir,
				_: ["login"],
				referrer: "pglite",
			};
			analytics.analyticsMiddleware(loginArgs);

			const workPath = join(configDir, "credentials.work.json");
			writeFileSync(
				workPath,
				JSON.stringify({
					access_token: "work-tok",
					refresh_token: "work-refresh",
					user_id: "user-work",
				}),
			);
			setAuthContext({
				source: "stored-credentials",
				configDir,
				profile: "work",
				storage: "file",
				credentialsPath: workPath,
				accessToken: "work-tok",
				refreshed: true,
			});
			analytics.refreshAnalyticsAttribution({
				apiKey: "work-tok",
				apiHost: api.url,
				configDir,
			});
			analytics.trackCommandSuccess(loginArgs);
			await analytics.closeAnalytics();

			const success = events.find(
				(e) => e.event === "cli_command_success",
			);
			expect(success?.userId).toBe("user-work");
			expect(success?.properties).toMatchObject({
				referrer: "pglite",
				accountId: "acct-work",
				authMethod: "oauth",
			});
		} finally {
			await api.close();
		}
	});

	it("aborts a queued refresh lookup when closeAnalytics times out", async () => {
		const api = await listen(() => {});
		try {
			const analytics = await import("./analytics.js");
			const { clearAuthContext, setAuthContext } = await import(
				"./auth_context.js"
			);
			clearAuthContext();
			const configDir = mkdtempSync(
				join(tmpdir(), "neon-analytics-abort-"),
			);
			analytics.useAnalyticsClientForTests(
				new Analytics({ writeKey: "test", host: collector.url }),
				"anon-abort",
			);

			const initArgs = {
				analytics: true,
				apiHost: api.url,
				configDir,
				_: ["init"],
				referrer: "pglite",
			};
			analytics.analyticsMiddleware(initArgs);
			setAuthContext({
				source: "api-key",
				apiKeyFrom: "flag",
				configDir,
			});
			analytics.refreshAnalyticsAttribution({
				apiKey: "hung-key",
				apiHost: api.url,
				configDir,
			});
			analytics.trackCommandSuccess(initArgs);

			const started = Date.now();
			await analytics.closeAnalytics();
			expect(Date.now() - started).toBeLessThan(3000);
			expect(events.at(-1)?.event).toBe("cli_command_success");
			expect(events.at(-1)?.properties?.referrer).toBe("pglite");
		} finally {
			await api.close();
		}
	});
});
