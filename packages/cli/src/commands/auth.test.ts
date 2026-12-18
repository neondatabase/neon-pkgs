import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { recordCredentialInputs } from "@neon-internals/cli-core/auth_selection";
import {
	createCredentialStore,
	KEYRING_SERVICE,
	type KeyringBackend,
	KeyringUnavailableError,
	KeyringUnreadableError,
	KeyringValueTooLargeError,
	keyringAccount,
} from "@neon-internals/cli-core/credential_store";
import * as profilesCore from "@neon-internals/cli-core/profiles";
import type { MutableResponse, OAuth2Server } from "oauth2-mock-server";
import { join } from "path";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	vi,
} from "vitest";
import * as analytics from "../analytics.js";
import { getApiClient, type NeonApiClient } from "../api.js";
import * as authModule from "../auth";
import { AuthRefreshError, NEONCTL_SCOPES, refreshToken } from "../auth";
import { claimableCredentialsPath } from "../claimable/state.js";
import * as credentialIo from "../credential_io.js";
import { log } from "../log.js";
import { test } from "../test_utils/fixtures";
import { startOauthServer } from "../test_utils/oauth_server";
import {
	authFlow,
	deleteCredentialsAt,
	ensureAuth,
	handler,
	locationForAuth,
} from "./auth";

const browser = vi.hoisted(() => ({
	visit: (url: string): Promise<unknown> => fetch(url),
}));
vi.mock("open", () => ({
	default: vi.fn(async (url: string) => {
		const opened = await browser.visit(url);
		return opened instanceof EventEmitter ? opened : new EventEmitter();
	}),
}));
vi.mock("../pkg.ts", () => ({ default: { version: "0.0.0" } }));

// Neither suite names a credential explicitly, so an exported NEON_API_KEY or NEON_PROFILE in
// the shell running the tests would redirect them: the key would satisfy auth outright, and the
// profile would send `authFlow` to write `credentials.<name>.json` instead of `credentials.json`.
beforeEach(() => {
	vi.stubEnv("NEON_API_KEY", "");
	vi.stubEnv("NEON_PROFILE", "");
});
afterEach(() => {
	vi.unstubAllEnvs();
});

describe("auth", () => {
	let configDir = "";
	let oauthServer: OAuth2Server;

	beforeAll(async () => {
		configDir = mkdtempSync("test-config");
		oauthServer = await startOauthServer();
	});

	afterAll(async () => {
		rmSync(configDir, { recursive: true });
		await oauthServer.stop();
	});

	test("should auth", async ({ runMockServer }) => {
		const server = await runMockServer("main");
		const info = vi.spyOn(log, "info");
		await authFlow({
			_: ["auth"],
			apiHost: `http://localhost:${(server.address() as AddressInfo).port}`,
			clientId: "test-client-id",
			configDir,
			forceAuth: true,
			oauthHost: `http://localhost:${oauthServer.address().port}`,
			allowUnsafeTls: true,
		});

		const credentials = JSON.parse(
			readFileSync(`${configDir}/credentials.json`, "utf-8"),
		);
		expect(credentials.access_token).toEqual(expect.any(String));
		expect(credentials.refresh_token).toEqual(expect.any(String));
		expect(credentials.user_id).toEqual(expect.any(String));
		expect(info).toHaveBeenCalledWith("Auth complete (profile DEFAULT)");
		info.mockRestore();
	});

	describe("hosts a named profile records", () => {
		const argv = process.argv;
		let dir = "";
		beforeEach(() => {
			dir = mkdtempSync(join(tmpdir(), "neon-login-hosts-"));
		});
		afterEach(() => {
			process.argv = argv;
			rmSync(dir, { recursive: true, force: true });
		});
		const invoke = (args: string[]) => {
			process.argv = ["node", "neon", ...args];
		};
		const entry = (name: string) =>
			JSON.parse(readFileSync(join(dir, "profiles.json"), "utf8"))
				.profiles[name];
		const unreachable = "http://127.0.0.1:9";

		test("login records the typed hosts, and a later login without them signs in at the recorded ones", async ({
			runMockServer,
		}) => {
			const server = await runMockServer("main");
			const apiHost = `http://localhost:${(server.address() as AddressInfo).port}`;
			const oauthHost = `http://localhost:${oauthServer.address().port}`;
			const props = {
				_: ["login"],
				clientId: "test-client-id",
				configDir: dir,
				forceAuth: true,
				allowUnsafeTls: true,
				profile: "stage",
			};

			invoke([
				"login",
				"--profile",
				"stage",
				"--api-host",
				apiHost,
				"--oauth-host",
				oauthHost,
			]);
			await handler({ ...props, apiHost, oauthHost });
			expect(entry("stage")).toMatchObject({ apiHost, oauthHost });

			invoke(["login", "--profile", "stage"]);
			await handler({
				...props,
				apiHost: unreachable,
				oauthHost: unreachable,
			});
			expect(entry("stage")).toMatchObject({ apiHost, oauthHost });
		});

		test("a sign-in a command starts for a named profile records the typed hosts", async ({
			runMockServer,
		}) => {
			const server = await runMockServer("main");
			const apiHost = `http://localhost:${(server.address() as AddressInfo).port}`;
			const oauthHost = `http://localhost:${oauthServer.address().port}`;

			writeFileSync(
				join(dir, "profiles.json"),
				JSON.stringify({
					version: 1,
					profiles: {
						fresh: { credentials: "credentials.fresh.json" },
					},
				}),
			);
			invoke([
				"projects",
				"list",
				"--profile",
				"fresh",
				"--api-host",
				apiHost,
				"--oauth-host",
				oauthHost,
			]);
			await ensureAuth({
				_: ["projects", "list"],
				apiHost,
				oauthHost,
				clientId: "test-client-id",
				configDir: dir,
				forceAuth: true,
				allowUnsafeTls: true,
				profile: "fresh",
				apiKey: "",
				apiClient: getApiClient({ apiKey: "", apiHost }),
				help: false,
			});

			expect(entry("fresh")).toMatchObject({ apiHost, oauthHost });
		});
	});

	test("completes a browser sign-in that finishes minutes after the URL is printed", async ({
		runMockServer,
	}) => {
		const server = await runMockServer("main");
		const dir = mkdtempSync(join(tmpdir(), "neon-slow-login-"));
		const visit = browser.visit;
		const printed = new Promise<string>((resolve) => {
			browser.visit = async (url) => resolve(url);
		});
		// Date stays real so token timestamps validate. fetch's timers are faked too, so advance
		// only while no request is in flight.
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			const login = authFlow({
				_: ["auth"],
				apiHost: `http://localhost:${(server.address() as AddressInfo).port}`,
				clientId: "test-client-id",
				configDir: dir,
				forceAuth: true,
				oauthHost: `http://localhost:${oauthServer.address().port}`,
				allowUnsafeTls: true,
			}).then(
				() => "signed in",
				(err: unknown) => err,
			);

			const authUrl = await printed;
			await vi.advanceTimersByTimeAsync(5 * 60_000);
			vi.useRealTimers();
			await fetch(authUrl);

			expect(await login).toBe("signed in");
			const credentials = JSON.parse(
				readFileSync(join(dir, "credentials.json"), "utf-8"),
			);
			expect(credentials.refresh_token).toEqual(expect.any(String));
		} finally {
			vi.useRealTimers();
			browser.visit = visit;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("keeps waiting with the Auth Url printed when no browser launcher is on PATH", async ({
		runMockServer,
	}) => {
		const server = await runMockServer("main");
		const dir = mkdtempSync(join(tmpdir(), "neon-no-browser-login-"));
		const visit = browser.visit;
		browser.visit = async () =>
			spawn(join(dir, "missing-launcher"), [], { stdio: "ignore" });
		const warning = vi.spyOn(log, "warning");
		const reported = vi.spyOn(analytics, "sendError");
		try {
			const login = authFlow({
				_: ["auth"],
				apiHost: `http://localhost:${(server.address() as AddressInfo).port}`,
				clientId: "test-client-id",
				configDir: dir,
				forceAuth: true,
				oauthHost: `http://localhost:${oauthServer.address().port}`,
				allowUnsafeTls: true,
			}).then(
				() => "signed in",
				(err: unknown) => err,
			);

			await vi.waitFor(() => expect(warning).toHaveBeenCalled());
			const [message] = warning.mock.calls[0];
			expect(message).toMatch(/^Failed to open web browser: .*ENOENT/);
			expect(reported).toHaveBeenCalledWith(
				expect.objectContaining({ code: "ENOENT" }),
				"AUTH_BROWSER_FAILED",
			);
			const authUrl = String(message)
				.split("\n")
				.find((line) =>
					line.startsWith(
						`http://localhost:${oauthServer.address().port}/`,
					),
				);
			expect(authUrl).toEqual(expect.any(String));
			await fetch(String(authUrl));

			expect(await login).toBe("signed in");
			const credentials = JSON.parse(
				readFileSync(join(dir, "credentials.json"), "utf-8"),
			);
			expect(credentials.refresh_token).toEqual(expect.any(String));
		} finally {
			warning.mockRestore();
			reported.mockRestore();
			browser.visit = visit;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	describe("the browser callback", () => {
		const visit = browser.visit;
		let dir = "";
		let exchanges = 0;
		let rejectExchange = false;
		const onTokenResponse = (
			response: MutableResponse,
			req: { body?: { grant_type?: unknown } },
		) => {
			if (req.body?.grant_type !== "authorization_code") return;
			exchanges += 1;
			if (rejectExchange) {
				response.statusCode = 400;
				response.body = { error: "invalid_grant" };
			}
		};

		beforeEach(() => {
			dir = mkdtempSync(join(tmpdir(), "neon-login-callback-"));
			exchanges = 0;
			rejectExchange = false;
			oauthServer.service.on("beforeResponse", onTokenResponse);
		});
		afterEach(() => {
			oauthServer.service.off("beforeResponse", onTokenResponse);
			browser.visit = visit;
			rmSync(dir, { recursive: true, force: true });
		});

		/** Follows the authorize redirect like a browser, then lets `land` request the callback. */
		const signIn = (
			server: { address: () => unknown },
			land: (callback: URL) => Promise<Response[]>,
		) => {
			let pages: Promise<Response[]> = Promise.resolve([]);
			browser.visit = async (url) => {
				const authorize = await fetch(url, { redirect: "manual" });
				const location = authorize.headers.get("location");
				if (!location)
					throw new Error("The authorize step did not redirect");
				pages = land(new URL(location));
				return pages;
			};
			const login = authFlow({
				_: ["auth"],
				apiHost: `http://localhost:${(server.address() as AddressInfo).port}`,
				clientId: "test-client-id",
				configDir: dir,
				forceAuth: true,
				oauthHost: `http://localhost:${oauthServer.address().port}`,
				allowUnsafeTls: true,
			}).then(
				() => "signed in",
				(err: unknown) => err,
			);
			return { login, pages: () => pages };
		};

		test("a repeated callback shares the first code exchange", async ({
			runMockServer,
		}) => {
			const server = await runMockServer("main");
			const { login, pages } = signIn(server, (callback) =>
				Promise.all([fetch(callback), fetch(callback)]),
			);

			expect(await login).toBe("signed in");
			const responses = await pages();
			expect(responses.map((page) => page.status)).toEqual([200, 200]);
			expect(exchanges).toBe(1);
			const credentials = JSON.parse(
				readFileSync(join(dir, "credentials.json"), "utf-8"),
			);
			expect(credentials.refresh_token).toEqual(expect.any(String));
		});

		test("a code the token endpoint rejects fails the sign-in", async ({
			runMockServer,
		}) => {
			const server = await runMockServer("main");
			rejectExchange = true;
			const { login, pages } = signIn(server, (callback) =>
				Promise.all([fetch(callback)]),
			);

			const err = await login;
			expect(err).toBeInstanceOf(Error);
			expect(err).toHaveProperty(
				"message",
				"The Neon authorization server rejected the sign-in: invalid_grant. Run the command again to sign in.",
			);
			const [page] = await pages();
			expect(page?.status).toBe(400);
			expect(exchanges).toBe(1);
			expect(existsSync(join(dir, "credentials.json"))).toBe(false);
		});

		test("a callback without a code or error does not use up the sign-in", async ({
			runMockServer,
		}) => {
			const server = await runMockServer("main");
			const { login, pages } = signIn(server, async (callback) => {
				const bare = await fetch(new URL("/callback", callback));
				const unrelated = await fetch(
					new URL(`/callback-other${callback.search}`, callback),
				);
				return [bare, unrelated, await fetch(callback)];
			});

			expect(await login).toBe("signed in");
			const responses = await pages();
			expect(responses.map((page) => page.status)).toEqual([
				400, 404, 200,
			]);
			expect(exchanges).toBe(1);
		});

		test("a denied consent fails the sign-in without a code exchange", async ({
			runMockServer,
		}) => {
			const server = await runMockServer("main");
			const { login, pages } = signIn(server, (callback) => {
				callback.searchParams.delete("code");
				callback.searchParams.set("error", "access_denied");
				return Promise.all([fetch(callback)]);
			});

			expect(await login).toHaveProperty(
				"message",
				"The Neon authorization server rejected the sign-in: access_denied. Run the command again to sign in.",
			);
			const [page] = await pages();
			expect(page?.status).toBe(400);
			expect(exchanges).toBe(0);
		});
	});

	const WINDOWS_KEYRING_LIMIT = 1280;

	/** Behaves like Windows Credential Manager: a native write above the limit throws. */
	const windowsKeyring = () => {
		const items = new Map<string, string>();
		const writes: number[] = [];
		const id = (service: string, account: string) =>
			`${service}\0${account}`;
		const keyring: KeyringBackend = {
			maxPasswordCodeUnits: WINDOWS_KEYRING_LIMIT,
			get: (service, account) => items.get(id(service, account)) ?? null,
			set: (service, account, password) => {
				writes.push(password.length);
				if (password.length > WINDOWS_KEYRING_LIMIT) {
					throw new Error("synthetic keyring payload limit exceeded");
				}
				items.set(id(service, account), password);
			},
			delete: (service, account) => items.delete(id(service, account)),
		};
		return { keyring, items, writes };
	};

	const keyringLogin = async (
		apiPort: number,
		dir: string,
		keyring: KeyringBackend,
	) => {
		const storeSpy = vi
			.spyOn(credentialIo, "storeFor")
			.mockImplementation((d: string) =>
				createCredentialStore(d, { keyring }),
			);
		try {
			await authFlow({
				_: ["auth"],
				apiHost: `http://localhost:${apiPort}`,
				clientId: "test-client-id",
				configDir: dir,
				forceAuth: true,
				oauthHost: `http://localhost:${oauthServer.address().port}`,
				allowUnsafeTls: true,
				keyring: true,
			});
		} finally {
			storeSpy.mockRestore();
		}
	};

	test("fits a full OAuth token response into the Windows keyring by storing only the fields the CLI reads", async ({
		runMockServer,
	}) => {
		const server = await runMockServer("main");
		const dir = mkdtempSync(join(tmpdir(), "neon-keyring-oauth-fields-"));
		let responseLength = 0;
		oauthServer.service.once("beforeResponse", (response) => {
			response.body.scope = NEONCTL_SCOPES.join(" ");
			responseLength = JSON.stringify(response.body).length;
		});
		const { keyring, writes } = windowsKeyring();

		try {
			await keyringLogin(
				(server.address() as AddressInfo).port,
				dir,
				keyring,
			);

			// The id_token and scope in a real response are what pushed it past the limit.
			expect(responseLength).toBeGreaterThan(WINDOWS_KEYRING_LIMIT);
			const raw = keyring.get(
				KEYRING_SERVICE,
				keyringAccount(dir, "DEFAULT"),
			);
			expect(JSON.parse(raw ?? "{}")).toEqual({
				type: "oauth",
				access_token: expect.any(String),
				refresh_token: expect.any(String),
				expires_at: expect.any(Number),
				user_id: expect.any(String),
			});
			expect(writes.length).toBeGreaterThan(0);
			expect(Math.max(...writes)).toBeLessThanOrEqual(
				WINDOWS_KEYRING_LIMIT,
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("fails with a clear error and writes nothing when the pruned credential still exceeds the keyring limit", async ({
		runMockServer,
	}) => {
		const server = await runMockServer("main");
		const dir = mkdtempSync(join(tmpdir(), "neon-keyring-oversized-"));
		oauthServer.service.once("beforeResponse", (response) => {
			response.body.access_token = "a".repeat(WINDOWS_KEYRING_LIMIT);
		});
		const { keyring, items, writes } = windowsKeyring();

		try {
			const login = keyringLogin(
				(server.address() as AddressInfo).port,
				dir,
				keyring,
			);
			await expect(login).rejects.toBeInstanceOf(
				KeyringValueTooLargeError,
			);
			await expect(login).rejects.toThrow(
				"Run `neon login --profile DEFAULT` without `--keyring`",
			);
			expect(writes).toEqual([]);
			expect(items.size).toBe(0);
			expect(existsSync(join(dir, "profiles.json"))).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("keeps the previous keyring credential when adding user_id pushes the new one past the limit", async ({
		runMockServer,
	}) => {
		const server = await runMockServer("main");
		const dir = mkdtempSync(join(tmpdir(), "neon-keyring-replace-"));
		const { keyring, writes } = windowsKeyring();
		const account = keyringAccount(dir, "DEFAULT");
		const prior = {
			type: "oauth",
			access_token: "prior",
			refresh_token: "prior-refresh",
			expires_at: Date.now() + 100_000,
			user_id: "prior-user",
		};
		keyring.set(KEYRING_SERVICE, account, JSON.stringify(prior));
		writes.length = 0;
		profilesCore.upsertProfile(dir, "DEFAULT", {
			credentials: "keyring",
			userId: "prior-user",
		});
		const profilesBefore = readFileSync(
			join(dir, "profiles.json"),
			"utf-8",
		);
		oauthServer.service.once("beforeResponse", (response) => {
			const withoutUserId = {
				type: "oauth",
				access_token: "",
				expires_at: Date.now(),
				refresh_token: response.body.refresh_token,
			};
			response.body.access_token = "a".repeat(
				WINDOWS_KEYRING_LIMIT -
					10 -
					JSON.stringify(withoutUserId).length,
			);
		});

		try {
			await expect(
				keyringLogin(
					(server.address() as AddressInfo).port,
					dir,
					keyring,
				),
			).rejects.toBeInstanceOf(KeyringValueTooLargeError);
			expect(writes).toEqual([]);
			expect(
				JSON.parse(keyring.get(KEYRING_SERVICE, account) ?? "{}"),
			).toEqual(prior);
			expect(readFileSync(join(dir, "profiles.json"), "utf-8")).toBe(
				profilesBefore,
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("refuses to open a browser when --keyring is set and unavailable", async ({
		runMockServer,
	}) => {
		const server = await runMockServer("main");
		const authSpy = vi.spyOn(authModule, "auth");
		const storeSpy = vi
			.spyOn(credentialIo, "storeFor")
			.mockImplementation((dir: string) =>
				createCredentialStore(dir, { keyring: null }),
			);
		try {
			await expect(
				authFlow({
					_: ["auth"],
					apiHost: `http://localhost:${(server.address() as AddressInfo).port}`,
					clientId: "test-client-id",
					configDir,
					forceAuth: true,
					oauthHost: `http://localhost:${oauthServer.address().port}`,
					allowUnsafeTls: true,
					keyring: true,
				}),
			).rejects.toBeInstanceOf(KeyringUnavailableError);
			expect(authSpy).not.toHaveBeenCalled();
		} finally {
			authSpy.mockRestore();
			storeSpy.mockRestore();
		}
	});

	test("an existing keyring pointer without the addon says to remove, not to drop --keyring", async ({
		runMockServer,
	}) => {
		const server = await runMockServer("main");
		writeFileSync(
			join(configDir, "profiles.json"),
			JSON.stringify({
				version: 1,
				profiles: { DEFAULT: { credentials: "keyring" } },
			}),
		);
		const authSpy = vi.spyOn(authModule, "auth");
		const storeSpy = vi
			.spyOn(credentialIo, "storeFor")
			.mockImplementation((dir: string) =>
				createCredentialStore(dir, { keyring: null }),
			);
		try {
			let err: unknown;
			try {
				await authFlow({
					_: ["auth"],
					apiHost: `http://localhost:${(server.address() as AddressInfo).port}`,
					clientId: "test-client-id",
					configDir,
					forceAuth: true,
					oauthHost: `http://localhost:${oauthServer.address().port}`,
					allowUnsafeTls: true,
				});
			} catch (caught) {
				err = caught;
			}
			expect(err).toBeInstanceOf(KeyringUnavailableError);
			expect(String(err)).toContain(
				"`neon profile remove DEFAULT --yes`",
			);
			expect(authSpy).not.toHaveBeenCalled();
		} finally {
			authSpy.mockRestore();
			storeSpy.mockRestore();
			rmSync(join(configDir, "profiles.json"), { force: true });
		}
	});

	test("locationForAuth follows a keyring pointer when --keyring is omitted or false", () => {
		writeFileSync(
			join(configDir, "profiles.json"),
			JSON.stringify({
				version: 1,
				profiles: { work: { credentials: "keyring" } },
			}),
		);
		try {
			expect(locationForAuth(configDir, "work").storage).toBe("keyring");
			expect(locationForAuth(configDir, "work", false).storage).toBe(
				"keyring",
			);
			expect(locationForAuth(configDir, "work", true).storage).toBe(
				"keyring",
			);
		} finally {
			rmSync(join(configDir, "profiles.json"), { force: true });
		}
	});

	test("omitted --keyring follows an existing keyring pointer", async ({
		runMockServer,
	}) => {
		const server = await runMockServer("main");
		writeFileSync(
			join(configDir, "profiles.json"),
			JSON.stringify({
				version: 1,
				profiles: { DEFAULT: { credentials: "keyring" } },
			}),
		);
		const items = new Map<string, string>();
		const id = (service: string, account: string) =>
			`${service}\0${account}`;
		const keyring: KeyringBackend = {
			get: (service, account) => items.get(id(service, account)) ?? null,
			set: (service, account, password) => {
				items.set(id(service, account), password);
			},
			delete: (service, account) => items.delete(id(service, account)),
		};
		const storeSpy = vi
			.spyOn(credentialIo, "storeFor")
			.mockImplementation((dir: string) =>
				createCredentialStore(dir, { keyring }),
			);
		try {
			await authFlow({
				_: ["auth"],
				apiHost: `http://localhost:${(server.address() as AddressInfo).port}`,
				clientId: "test-client-id",
				configDir,
				forceAuth: true,
				oauthHost: `http://localhost:${oauthServer.address().port}`,
				allowUnsafeTls: true,
			});
			expect(items.size).toBe(1);
		} finally {
			storeSpy.mockRestore();
			rmSync(join(configDir, "profiles.json"), { force: true });
		}
	});

	test("auth --keyring deletes the owned credentials file and revokes the old session once", async ({
		runMockServer,
	}) => {
		const server = await runMockServer("main");
		writeFileSync(
			join(configDir, "credentials.json"),
			JSON.stringify({
				type: "oauth",
				access_token: "old",
				refresh_token: "old-r",
				user_id: "u1",
			}),
		);
		const items = new Map<string, string>();
		const id = (service: string, account: string) =>
			`${service}\0${account}`;
		const keyring: KeyringBackend = {
			get: (service, account) => items.get(id(service, account)) ?? null,
			set: (service, account, password) => {
				items.set(id(service, account), password);
			},
			delete: (service, account) => items.delete(id(service, account)),
		};
		const storeSpy = vi
			.spyOn(credentialIo, "storeFor")
			.mockImplementation((dir: string) =>
				createCredentialStore(dir, { keyring }),
			);
		const revokeSpy = vi
			.spyOn(authModule, "revokeToken")
			.mockResolvedValue(true);
		const infoSpy = vi.spyOn(log, "info");
		try {
			await authFlow({
				_: ["auth"],
				apiHost: `http://localhost:${(server.address() as AddressInfo).port}`,
				clientId: "test-client-id",
				configDir,
				forceAuth: true,
				oauthHost: `http://localhost:${oauthServer.address().port}`,
				allowUnsafeTls: true,
				keyring: true,
			});
			expect(existsSync(join(configDir, "credentials.json"))).toBe(false);
			expect(revokeSpy).toHaveBeenCalledTimes(1);
			expect(revokeSpy.mock.calls[0]?.[1]).toMatchObject({
				refresh_token: "old-r",
			});
			expect(
				infoSpy.mock.calls.some(
					(call) =>
						typeof call[0] === "string" &&
						call[0].startsWith("Deleted"),
				),
			).toBe(true);
			expect(
				infoSpy.mock.calls.some(
					(call) => call[0] === "Signed out the session it replaced",
				),
			).toBe(true);
		} finally {
			revokeSpy.mockRestore();
			infoSpy.mockRestore();
			storeSpy.mockRestore();
			rmSync(join(configDir, "profiles.json"), { force: true });
			rmSync(join(configDir, "credentials.json"), { force: true });
		}
	});

	test("auth without --keyring overwrites a file and does not revoke", async ({
		runMockServer,
	}) => {
		const server = await runMockServer("main");
		writeFileSync(
			join(configDir, "credentials.json"),
			JSON.stringify({
				type: "oauth",
				access_token: "old",
				refresh_token: "old-r",
				user_id: "u1",
			}),
		);
		const revokeSpy = vi
			.spyOn(authModule, "revokeToken")
			.mockResolvedValue(true);
		try {
			await authFlow({
				_: ["auth"],
				apiHost: `http://localhost:${(server.address() as AddressInfo).port}`,
				clientId: "test-client-id",
				configDir,
				forceAuth: true,
				oauthHost: `http://localhost:${oauthServer.address().port}`,
				allowUnsafeTls: true,
			});
			expect(existsSync(join(configDir, "credentials.json"))).toBe(true);
			expect(revokeSpy).not.toHaveBeenCalled();
		} finally {
			revokeSpy.mockRestore();
			rmSync(join(configDir, "credentials.json"), { force: true });
		}
	});

	test("throws when credentials cannot be saved", async ({
		runMockServer,
	}) => {
		const server = await runMockServer("main");
		const storeSpy = vi
			.spyOn(credentialIo, "storeFor")
			.mockImplementation((dir: string) => {
				const store = createCredentialStore(dir, { keyring: null });
				return {
					...store,
					write: () => {
						throw new Error("disk full");
					},
				};
			});
		try {
			await expect(
				authFlow({
					_: ["auth"],
					apiHost: `http://localhost:${(server.address() as AddressInfo).port}`,
					clientId: "test-client-id",
					configDir,
					forceAuth: true,
					oauthHost: `http://localhost:${oauthServer.address().port}`,
					allowUnsafeTls: true,
				}),
			).rejects.toThrow(/disk full/);
		} finally {
			storeSpy.mockRestore();
		}
	});

	test("a failed keyring save does not revoke the file it would replace", async ({
		runMockServer,
	}) => {
		const server = await runMockServer("main");
		writeFileSync(
			join(configDir, "credentials.json"),
			JSON.stringify({
				type: "oauth",
				access_token: "old",
				refresh_token: "old-r",
				user_id: "u1",
			}),
		);
		const items = new Map<string, string>();
		const id = (service: string, account: string) =>
			`${service}\0${account}`;
		const keyring: KeyringBackend = {
			get: (service, account) => items.get(id(service, account)) ?? null,
			set: (service, account, password) => {
				items.set(id(service, account), password);
			},
			delete: (service, account) => items.delete(id(service, account)),
		};
		const storeSpy = vi
			.spyOn(credentialIo, "storeFor")
			.mockImplementation((dir: string) => {
				const store = createCredentialStore(dir, { keyring });
				return {
					...store,
					write: () => {
						throw new Error("disk full");
					},
				};
			});
		const revokeSpy = vi
			.spyOn(authModule, "revokeToken")
			.mockResolvedValue(true);
		try {
			await expect(
				authFlow({
					_: ["auth"],
					apiHost: `http://localhost:${(server.address() as AddressInfo).port}`,
					clientId: "test-client-id",
					configDir,
					forceAuth: true,
					oauthHost: `http://localhost:${oauthServer.address().port}`,
					allowUnsafeTls: true,
					keyring: true,
				}),
			).rejects.toThrow(/disk full/);
			expect(revokeSpy).not.toHaveBeenCalled();
			expect(existsSync(join(configDir, "credentials.json"))).toBe(true);
		} finally {
			revokeSpy.mockRestore();
			storeSpy.mockRestore();
			rmSync(join(configDir, "credentials.json"), { force: true });
		}
	});

	test("does not delete an existing keyring item when profiles.json cannot be updated", async ({
		runMockServer,
	}) => {
		const server = await runMockServer("main");
		writeFileSync(
			join(configDir, "profiles.json"),
			JSON.stringify({
				version: 1,
				profiles: { DEFAULT: { credentials: "keyring" } },
			}),
		);
		const items = new Map<string, string>();
		const id = (service: string, account: string) =>
			`${service}\0${account}`;
		const keyring: KeyringBackend & { size(): number } = {
			get: (service, account) => items.get(id(service, account)) ?? null,
			set: (service, account, password) => {
				items.set(id(service, account), password);
			},
			delete: (service, account) => items.delete(id(service, account)),
			size: () => items.size,
		};
		keyring.set(
			KEYRING_SERVICE,
			keyringAccount(configDir, "DEFAULT"),
			JSON.stringify({
				type: "oauth",
				access_token: "old-token",
				refresh_token: "old-refresh",
				user_id: "u1",
			}),
		);
		const storeSpy = vi
			.spyOn(credentialIo, "storeFor")
			.mockImplementation((dir: string) =>
				createCredentialStore(dir, { keyring }),
			);
		const upsertSpy = vi
			.spyOn(profilesCore, "upsertProfile")
			.mockImplementation(() => {
				throw new Error("profiles.json unwritable");
			});
		try {
			await expect(
				authFlow({
					_: ["auth"],
					apiHost: `http://localhost:${(server.address() as AddressInfo).port}`,
					clientId: "test-client-id",
					configDir,
					forceAuth: true,
					oauthHost: `http://localhost:${oauthServer.address().port}`,
					allowUnsafeTls: true,
					keyring: true,
				}),
			).rejects.toThrow(/profiles.json unwritable/);
			expect(keyring.size()).toBe(1);
			const raw = keyring.get(
				KEYRING_SERVICE,
				keyringAccount(configDir, "DEFAULT"),
			);
			expect(raw).not.toBeNull();
			expect(JSON.parse(raw ?? "{}").access_token).not.toBe("old-token");
		} finally {
			upsertSpy.mockRestore();
			storeSpy.mockRestore();
			rmSync(join(configDir, "profiles.json"), { force: true });
		}
	});

	test("rolls back a new keyring item when profiles.json cannot be updated", async ({
		runMockServer,
	}) => {
		const server = await runMockServer("main");
		rmSync(join(configDir, "profiles.json"), { force: true });
		rmSync(join(configDir, "credentials.json"), { force: true });
		const items = new Map<string, string>();
		const id = (service: string, account: string) =>
			`${service}\0${account}`;
		const keyring: KeyringBackend & { size(): number } = {
			get: (service, account) => items.get(id(service, account)) ?? null,
			set: (service, account, password) => {
				items.set(id(service, account), password);
			},
			delete: (service, account) => items.delete(id(service, account)),
			size: () => items.size,
		};
		const storeSpy = vi
			.spyOn(credentialIo, "storeFor")
			.mockImplementation((dir: string) =>
				createCredentialStore(dir, { keyring }),
			);
		const upsertSpy = vi
			.spyOn(profilesCore, "upsertProfile")
			.mockImplementation(() => {
				throw new Error("profiles.json unwritable");
			});
		try {
			await expect(
				authFlow({
					_: ["auth"],
					apiHost: `http://localhost:${(server.address() as AddressInfo).port}`,
					clientId: "test-client-id",
					configDir,
					forceAuth: true,
					oauthHost: `http://localhost:${oauthServer.address().port}`,
					allowUnsafeTls: true,
					keyring: true,
				}),
			).rejects.toThrow(/profiles.json unwritable/);
			expect(keyring.size()).toBe(0);
		} finally {
			upsertSpy.mockRestore();
			storeSpy.mockRestore();
		}
	});

	test("warns when rollback cannot confirm the new keyring item is gone", async ({
		runMockServer,
	}) => {
		const server = await runMockServer("main");
		rmSync(join(configDir, "profiles.json"), { force: true });
		rmSync(join(configDir, "credentials.json"), { force: true });
		const items = new Map<string, string>();
		const id = (service: string, account: string) =>
			`${service}\0${account}`;
		const keyring: KeyringBackend & { size(): number } = {
			get: (service, account) => items.get(id(service, account)) ?? null,
			set: (service, account, password) => {
				items.set(id(service, account), password);
			},
			delete: () => false,
			size: () => items.size,
		};
		const storeSpy = vi
			.spyOn(credentialIo, "storeFor")
			.mockImplementation((dir: string) =>
				createCredentialStore(dir, { keyring }),
			);
		const upsertSpy = vi
			.spyOn(profilesCore, "upsertProfile")
			.mockImplementation(() => {
				throw new Error("profiles.json unwritable");
			});
		const warnSpy = vi.spyOn(log, "warning");
		try {
			await expect(
				authFlow({
					_: ["auth"],
					apiHost: `http://localhost:${(server.address() as AddressInfo).port}`,
					clientId: "test-client-id",
					configDir,
					forceAuth: true,
					oauthHost: `http://localhost:${oauthServer.address().port}`,
					allowUnsafeTls: true,
					keyring: true,
				}),
			).rejects.toThrow(/profiles.json unwritable/);
			expect(keyring.size()).toBe(1);
			expect(warnSpy).toHaveBeenCalledWith(
				'Could not confirm the new OS keyring item for profile "%s" was removed after a failed save.',
				"DEFAULT",
			);
		} finally {
			warnSpy.mockRestore();
			upsertSpy.mockRestore();
			storeSpy.mockRestore();
		}
	});
});

describe("ensureAuth", () => {
	let configDir = "";
	let oauthServer: OAuth2Server;
	let mockApiClient: NeonApiClient;
	let authSpy: any;
	let refreshTokenSpy: any;

	beforeAll(async () => {
		configDir = mkdtempSync("test-config");
		oauthServer = await startOauthServer();
		mockApiClient = {} as NeonApiClient;
		authSpy = vi.spyOn(authModule, "auth");
		refreshTokenSpy = vi.spyOn(authModule, "refreshToken");
	});

	afterAll(async () => {
		rmSync(configDir, { recursive: true });
		await oauthServer.stop();
		vi.restoreAllMocks();
	});

	beforeEach(() => {
		authSpy.mockClear();
		refreshTokenSpy.mockClear();
	});

	const setupTestProps = (server: any) => ({
		_: ["some-command"],
		configDir,
		oauthHost: `http://localhost:${oauthServer.address().port}`,
		clientId: "test-client-id",
		forceAuth: true,
		apiKey: "",
		apiHost: `http://localhost:${(server.address() as AddressInfo).port}`,
		help: false,
		apiClient: mockApiClient,
		allowUnsafeTls: true,
	});

	test("does not start a new auth flow when refresh fails", async ({
		runMockServer,
	}) => {
		refreshTokenSpy.mockImplementationOnce(() =>
			Promise.reject(new Error("AUTH_REFRESH_FAILED")),
		);

		const server = await runMockServer("main");
		const expiredTokenSet = {
			access_token: "expired-token",
			refresh_token: "refresh-token",
			expires_at: Date.now() - 3600 * 1000,
		};

		writeFileSync(
			join(configDir, "credentials.json"),
			JSON.stringify(expiredTokenSet),
			{ mode: 0o700 },
		);

		const props = setupTestProps(server);
		await expect(ensureAuth(props)).rejects.toBeInstanceOf(
			AuthRefreshError,
		);

		expect(refreshTokenSpy).toHaveBeenCalledTimes(1);
		expect(authSpy).not.toHaveBeenCalled();
	});

	test("does not start OAuth when a keyring pointer's get returns null", async ({
		runMockServer,
	}) => {
		const server = await runMockServer("main");
		writeFileSync(
			join(configDir, "profiles.json"),
			JSON.stringify({
				version: 1,
				profiles: { DEFAULT: { credentials: "keyring" } },
			}),
		);
		rmSync(join(configDir, "credentials.json"), { force: true });
		const storeSpy = vi
			.spyOn(credentialIo, "storeFor")
			.mockImplementation((dir: string) =>
				createCredentialStore(dir, {
					keyring: {
						get: () => null,
						set: () => undefined,
						delete: () => false,
					},
				}),
			);
		try {
			await expect(
				ensureAuth(setupTestProps(server)),
			).rejects.toBeInstanceOf(KeyringUnreadableError);
			expect(authSpy).not.toHaveBeenCalled();
		} finally {
			storeSpy.mockRestore();
			rmSync(join(configDir, "profiles.json"), { force: true });
		}
	});

	test("does not start OAuth when a refreshed token cannot be persisted", async ({
		runMockServer,
	}) => {
		refreshTokenSpy.mockImplementationOnce(() =>
			Promise.resolve({
				access_token: "new-token",
				refresh_token: "new-refresh-token",
				expires_at: Math.floor(Date.now() / 1000) + 3600,
			}),
		);
		const server = await runMockServer("main");
		writeFileSync(
			join(configDir, "credentials.json"),
			JSON.stringify({
				access_token: "expired-token",
				refresh_token: "refresh-token",
				expires_at: Date.now() - 3600 * 1000,
			}),
			{ mode: 0o700 },
		);
		const storeSpy = vi
			.spyOn(credentialIo, "storeFor")
			.mockImplementation((dir: string) => {
				const store = createCredentialStore(dir, {
					keyring: null,
				});
				return {
					...store,
					write: () => {
						throw new Error("keyring write failed");
					},
				};
			});
		try {
			await expect(ensureAuth(setupTestProps(server))).rejects.toThrow(
				/keyring write failed/,
			);
			expect(authSpy).not.toHaveBeenCalled();
		} finally {
			storeSpy.mockRestore();
		}
	});

	test("should trigger auth flow when credentials.json does not exist", async ({
		runMockServer,
	}) => {
		const server = await runMockServer("main");

		// Ensure the credentials file does not exist
		const credentialsPath = join(configDir, "credentials.json");
		if (existsSync(credentialsPath)) {
			rmSync(credentialsPath);
		}

		const props = setupTestProps(server);
		await ensureAuth(props);

		expect(authSpy).toHaveBeenCalledTimes(1);
		expect(refreshTokenSpy).not.toHaveBeenCalled();
		expect(props.apiKey).toEqual(expect.any(String));
	});

	// Changed deliberately: an invalid credentials file used to be treated as absent, so this
	// command would sign in over the top of it — overwriting a file the user might have wanted
	// back, possibly as a different account. It now stops and says how to replace it.
	test("should refuse and name the file when credentials.json is invalid", async ({
		runMockServer,
	}) => {
		const server = await runMockServer("main");
		writeFileSync(join(configDir, "credentials.json"), "invalid json", {
			mode: 0o700,
		});

		const props = setupTestProps(server);
		await expect(ensureAuth(props)).rejects.toThrow(/not valid JSON/);
		expect(authSpy).not.toHaveBeenCalled();
	});

	test("does not parse a leftover Claimable assertion when --api-key is set", async ({
		runMockServer,
	}) => {
		const server = await runMockServer("main");
		const contextFile = join(configDir, ".neon");
		const projectId = "patient-art-12345";
		writeFileSync(
			contextFile,
			JSON.stringify({ projectId, branch: "main" }),
		);
		writeFileSync(claimableCredentialsPath(configDir, projectId), "{", {
			mode: 0o600,
		});
		recordCredentialInputs({
			apiKeyFlag: "napi_test",
			apiKeyEnv: "",
			profileEnv: "",
			profileFlag: "",
			configDir,
		});
		try {
			const props = {
				...setupTestProps(server),
				apiKey: "napi_test",
				contextFile,
			};
			await ensureAuth(props);
			expect(props.apiKey).toBe("napi_test");
			expect(authSpy).not.toHaveBeenCalled();
		} finally {
			recordCredentialInputs({
				apiKeyFlag: "",
				apiKeyEnv: "",
				profileEnv: "",
				profileFlag: "",
				configDir,
			});
			rmSync(contextFile, { force: true });
			rmSync(claimableCredentialsPath(configDir, projectId), {
				force: true,
			});
		}
	});

	test("should try refresh when token is missing access_token but has refresh_token", async ({
		runMockServer,
	}) => {
		const server = await runMockServer("main");
		const tokenWithoutAccess = {
			refresh_token: "refresh-token",
		};

		writeFileSync(
			join(configDir, "credentials.json"),
			JSON.stringify(tokenWithoutAccess),
			{ mode: 0o700 },
		);

		refreshTokenSpy.mockImplementationOnce(() =>
			Promise.resolve({
				access_token: "refreshed-token",
				refresh_token: "new-refresh-token",
				expires_at: Math.floor(Date.now() / 1000) + 3600,
			}),
		);

		const props = setupTestProps(server);
		await ensureAuth(props);

		expect(refreshTokenSpy).toHaveBeenCalledTimes(1);
		expect(authSpy).not.toHaveBeenCalled();
		expect(props.apiKey).toBe("refreshed-token");
	});

	test("should use existing valid token", async ({ runMockServer }) => {
		const server = await runMockServer("main");
		const validTokenSet = {
			access_token: "valid-token",
			refresh_token: "refresh-token",
			expires_at: Date.now() + 3600 * 1000, // 1 hour from now
		};

		writeFileSync(
			join(configDir, "credentials.json"),
			JSON.stringify(validTokenSet),
			{ mode: 0o700 },
		);

		const props = setupTestProps(server);
		await ensureAuth(props);

		expect(authSpy).not.toHaveBeenCalled();
		expect(refreshTokenSpy).not.toHaveBeenCalled();
		expect(props.apiKey).toBe("valid-token");
	});

	test("should skip global auth for inspect db --db-url", async ({
		runMockServer,
	}) => {
		const server = await runMockServer("main");
		const credentialsPath = join(configDir, "credentials.json");
		if (existsSync(credentialsPath)) {
			rmSync(credentialsPath);
		}

		await ensureAuth({
			...setupTestProps(server),
			_: ["inspect", "db", "table-sizes"],
			dbUrl: "postgresql://127.0.0.1:1/postgres",
		});

		expect(authSpy).not.toHaveBeenCalled();
		expect(refreshTokenSpy).not.toHaveBeenCalled();
	});

	test("inspect db --db-url does not refresh or refuse broken stored credentials", async ({
		runMockServer,
	}) => {
		const server = await runMockServer("main");
		writeFileSync(join(configDir, "credentials.json"), "invalid json", {
			mode: 0o700,
		});

		await ensureAuth({
			...setupTestProps(server),
			_: ["inspect", "db", "locks"],
			dbUrl: "postgresql://127.0.0.1:1/postgres",
		});

		expect(authSpy).not.toHaveBeenCalled();
		expect(refreshTokenSpy).not.toHaveBeenCalled();
	});

	test("inspect db --db-url does not refresh an expired stored token", async ({
		runMockServer,
	}) => {
		const server = await runMockServer("main");
		writeFileSync(
			join(configDir, "credentials.json"),
			JSON.stringify({
				access_token: "expired-token",
				refresh_token: "refresh-token",
				expires_at: Date.now() - 3600 * 1000,
			}),
			{ mode: 0o700 },
		);

		await ensureAuth({
			...setupTestProps(server),
			_: ["inspect", "db", "table-sizes"],
			dbUrl: "postgresql://127.0.0.1:1/postgres",
		});

		expect(authSpy).not.toHaveBeenCalled();
		expect(refreshTokenSpy).not.toHaveBeenCalled();
	});

	test("should skip global auth for git install/uninstall/status (local-only)", async ({
		runMockServer,
	}) => {
		const server = await runMockServer("main");
		const credentialsPath = join(configDir, "credentials.json");
		if (existsSync(credentialsPath)) {
			rmSync(credentialsPath);
		}

		for (const argv of [
			["git", "install"],
			["git", "uninstall"],
			["git", "status"],
		]) {
			await ensureAuth({ ...setupTestProps(server), _: argv });
		}

		expect(authSpy).not.toHaveBeenCalled();
		expect(refreshTokenSpy).not.toHaveBeenCalled();
	});

	test("does NOT skip global auth for git sync or cleanup (both can reach the API)", async ({
		runMockServer,
	}) => {
		const server = await runMockServer("main");
		const credentialsPath = join(configDir, "credentials.json");
		if (existsSync(credentialsPath)) {
			rmSync(credentialsPath);
		}

		await ensureAuth({ ...setupTestProps(server), _: ["git", "sync"] });
		expect(authSpy).toHaveBeenCalledTimes(1);

		authSpy.mockClear();
		if (existsSync(credentialsPath)) {
			rmSync(credentialsPath); // the first call's flow just wrote one — start fresh.
		}
		await ensureAuth({ ...setupTestProps(server), _: ["git", "cleanup"] });
		expect(authSpy).toHaveBeenCalledTimes(1);
	});

	test("skips global auth for a hook-triggered git sync in a repo that never ran install", async ({
		runMockServer,
	}) => {
		// This is the case a shared `core.hooksPath` can trigger in a repo that never opted
		// in: auth must never run, regardless of stored credentials.
		const server = await runMockServer("main");
		const credentialsPath = join(configDir, "credentials.json");
		if (existsSync(credentialsPath)) {
			rmSync(credentialsPath);
		}
		process.env.NEON_GIT_HOOK = "1";
		try {
			await ensureAuth({ ...setupTestProps(server), _: ["git", "sync"] });
		} finally {
			delete process.env.NEON_GIT_HOOK;
		}

		expect(authSpy).not.toHaveBeenCalled();
		expect(refreshTokenSpy).not.toHaveBeenCalled();
	});

	test("should skip global auth for ask command", async ({
		runMockServer,
	}) => {
		const server = await runMockServer("main");

		const credentialsPath = join(configDir, "credentials.json");
		if (existsSync(credentialsPath)) {
			rmSync(credentialsPath);
		}

		const props = {
			...setupTestProps(server),
			_: ["ask"],
		};

		await ensureAuth(props);

		expect(authSpy).not.toHaveBeenCalled();
		expect(refreshTokenSpy).not.toHaveBeenCalled();
	});

	test("ask does not refresh or refuse broken stored credentials", async ({
		runMockServer,
	}) => {
		const server = await runMockServer("main");
		writeFileSync(join(configDir, "credentials.json"), "invalid json", {
			mode: 0o700,
		});

		await ensureAuth({
			...setupTestProps(server),
			_: ["ask"],
		});

		expect(authSpy).not.toHaveBeenCalled();
		expect(refreshTokenSpy).not.toHaveBeenCalled();
	});

	test("feedback skips auth even with broken stored credentials", async ({
		runMockServer,
	}) => {
		const server = await runMockServer("main");
		writeFileSync(join(configDir, "credentials.json"), "invalid json", {
			mode: 0o700,
		});

		await ensureAuth({
			...setupTestProps(server),
			_: ["feedback"],
		});

		expect(authSpy).not.toHaveBeenCalled();
		expect(refreshTokenSpy).not.toHaveBeenCalled();
	});

	test("should skip global auth for init command", async ({
		runMockServer,
	}) => {
		const server = await runMockServer("main");

		const credentialsPath = join(configDir, "credentials.json");
		if (existsSync(credentialsPath)) {
			rmSync(credentialsPath);
		}

		const props = {
			...setupTestProps(server),
			_: ["init"],
		};

		await ensureAuth(props);

		expect(authSpy).not.toHaveBeenCalled();
		expect(refreshTokenSpy).not.toHaveBeenCalled();
	});

	test("init does not refresh or refuse broken stored credentials", async ({
		runMockServer,
	}) => {
		const server = await runMockServer("main");
		writeFileSync(join(configDir, "credentials.json"), "invalid json", {
			mode: 0o700,
		});

		await ensureAuth({
			...setupTestProps(server),
			_: ["init"],
		});

		expect(authSpy).not.toHaveBeenCalled();
		expect(refreshTokenSpy).not.toHaveBeenCalled();
	});

	test("init does not refresh an expired stored token", async ({
		runMockServer,
	}) => {
		const server = await runMockServer("main");
		writeFileSync(
			join(configDir, "credentials.json"),
			JSON.stringify({
				access_token: "expired-token",
				refresh_token: "refresh-token",
				expires_at: Date.now() - 3600 * 1000,
			}),
			{ mode: 0o700 },
		);

		await ensureAuth({
			...setupTestProps(server),
			_: ["init"],
		});

		expect(authSpy).not.toHaveBeenCalled();
		expect(refreshTokenSpy).not.toHaveBeenCalled();
	});

	test("init still rejects --api-key together with --profile", async ({
		runMockServer,
	}) => {
		const server = await runMockServer("main");
		recordCredentialInputs({
			apiKeyFlag: "napi_test",
			apiKeyEnv: "",
			profileEnv: "",
			profileFlag: "work",
			configDir,
		});
		try {
			await expect(
				ensureAuth({
					...setupTestProps(server),
					_: ["init"],
					profile: "work",
				}),
			).rejects.toThrow(/--api-key or --profile, not both/);
		} finally {
			recordCredentialInputs({
				apiKeyFlag: "",
				apiKeyEnv: "",
				profileEnv: "",
				profileFlag: "",
				configDir: "",
			});
		}
	});

	test("should successfully refresh expired token", async ({
		runMockServer,
	}) => {
		refreshTokenSpy.mockImplementationOnce(() =>
			Promise.resolve({
				access_token: "new-token",
				refresh_token: "new-refresh-token",
				expires_at: Math.floor(Date.now() / 1000) + 3600,
			}),
		);

		const server = await runMockServer("main");
		const expiredTokenSet = {
			access_token: "expired-token",
			refresh_token: "refresh-token",
			expires_at: Date.now() - 3600 * 1000, // expired 1 hour ago
		};

		writeFileSync(
			join(configDir, "credentials.json"),
			JSON.stringify(expiredTokenSet),
			{ mode: 0o700 },
		);

		const props = setupTestProps(server);
		await ensureAuth(props);

		expect(refreshTokenSpy).toHaveBeenCalledTimes(1);
		expect(authSpy).not.toHaveBeenCalled();
		expect(props.apiKey).toBe("new-token");
	});
});

describe("deleteCredentialsAt", () => {
	let configDir = "";

	beforeAll(() => {
		configDir = mkdtempSync("test-config-delete");
	});

	afterAll(() => {
		rmSync(configDir, { recursive: true });
	});

	test("should successfully delete credentials file", () => {
		const credentialsPath = join(configDir, "credentials.json");
		writeFileSync(credentialsPath, "test-content", { mode: 0o700 });

		expect(existsSync(credentialsPath)).toBe(true);

		deleteCredentialsAt(
			{
				profile: "DEFAULT",
				storage: "file",
				path: credentialsPath,
			},
			configDir,
		);

		expect(existsSync(credentialsPath)).toBe(false);
	});

	test("should handle non-existent file gracefully", () => {
		const nonExistentDir = mkdtempSync("test-config-nonexistent");

		// Ensure the file doesn't exist
		const credentialsPath = join(nonExistentDir, "credentials.json");
		if (existsSync(credentialsPath)) {
			rmSync(credentialsPath);
		}

		expect(existsSync(credentialsPath)).toBe(false);

		// Should not throw an error
		expect(() => {
			deleteCredentialsAt(
				{
					profile: "DEFAULT",
					storage: "file",
					path: credentialsPath,
				},
				nonExistentDir,
			);
		}).not.toThrow();

		rmSync(nonExistentDir, { recursive: true });
	});
});

describe("refreshToken", () => {
	test("refuses a remote HTTP authorization server", async () => {
		await expect(
			refreshToken(
				{ oauthHost: "http://example.com", clientId: "neonctl" },
				{ refresh_token: "refresh-token" },
			),
		).rejects.toThrow(/only requests to HTTPS are allowed/);
	});

	test("refuses a loopback issuer that advertises a remote HTTP token endpoint", async () => {
		let port = 0;
		const server = createServer((req, res) => {
			const url = new URL(req.url ?? "/", "http://127.0.0.1");
			if (url.pathname !== "/.well-known/openid-configuration") {
				res.writeHead(404);
				res.end();
				return;
			}
			const body = JSON.stringify({
				issuer: `http://127.0.0.1:${port}`,
				token_endpoint: "http://example.com/oauth2/token",
				authorization_endpoint: `http://127.0.0.1:${port}/authorize`,
			});
			res.writeHead(200, { "content-type": "application/json" });
			res.end(body);
		});
		await new Promise<void>((resolve) => {
			server.listen(0, "127.0.0.1", resolve);
		});
		port = (server.address() as AddressInfo).port;
		try {
			await expect(
				refreshToken(
					{
						oauthHost: `http://127.0.0.1:${port}`,
						clientId: "neonctl",
					},
					{ refresh_token: "refresh-token" },
				),
			).rejects.toThrow(/not HTTPS or loopback HTTP/);
		} finally {
			await new Promise<void>((resolve, reject) => {
				server.close((err) => (err ? reject(err) : resolve()));
			});
		}
	});
});
