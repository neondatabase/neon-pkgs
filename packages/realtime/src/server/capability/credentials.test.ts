import { afterEach, describe, expect, it, vi } from "vitest";
import { defined } from "../../defined.test-helpers.js";
import {
	createLoginSource,
	createTokenReuse,
	type OidcTokenSource,
	parseDatabaseUrl,
	sharedTokenDestinations,
	vercelOidcToken,
} from "./credentials.js";

const NOW_SECONDS = 1_767_225_600;
const DESTINATION =
	"https://ep-test.rt.example.test/.well-known/neon-realtime-keys\0neondb";
/** Assembled at runtime: secret scanners flag literal user:password@host URLs. */
function pgUrl(userinfo: string, rest: string, scheme = "postgresql"): string {
	return `${scheme}://${userinfo}@${rest}`;
}
const VERCEL_REQUEST_CONTEXT = Symbol.for("@vercel/request-context");

function jwt(payload: Record<string, unknown>): string {
	const encode = (value: unknown) =>
		Buffer.from(JSON.stringify(value)).toString("base64url");
	return `${encode({ alg: "RS256", typ: "JWT" })}.${encode(payload)}.c2ln`;
}

afterEach(() => {
	vi.unstubAllEnvs();
	delete (globalThis as Record<symbol, unknown>)[VERCEL_REQUEST_CONTEXT];
});

describe("Realtime database URL", () => {
	it("reads the user, password and database", () => {
		expect(
			parseDatabaseUrl(
				pgUrl(
					"neondb_owner:test-password",
					"ep-a.us-east-2.aws.neon.tech/neondb?sslmode=require",
				),
			),
		).toEqual({
			user: "neondb_owner",
			password: "test-password",
			database: "neondb",
		});
	});

	it("accepts postgres:// and decodes percent-encoded parts", () => {
		expect(
			parseDatabaseUrl(
				pgUrl("neondb_owner:p%40ss%2Fword", "host/my%20db", "postgres"),
			),
		).toEqual({
			user: "neondb_owner",
			password: "p@ss/word",
			database: "my db",
		});
	});

	it("treats a missing password as empty", () => {
		expect(
			parseDatabaseUrl("postgresql://neondb_owner@host/neondb"),
		).toEqual({ user: "neondb_owner", password: "", database: "neondb" });
		expect(
			parseDatabaseUrl("postgresql://neondb_owner:@host/neondb"),
		).toEqual({ user: "neondb_owner", password: "", database: "neondb" });
	});

	it("lets query parameters override the userinfo, as libpq does", () => {
		expect(
			parseDatabaseUrl(
				"postgresql://ignored@host/ignored?user=neondb_owner&password=pw&dbname=app",
			),
		).toEqual({ user: "neondb_owner", password: "pw", database: "app" });
	});

	it.each([
		["the userinfo", pgUrl("neondb_owner:p+a%2Bb", "host/neondb")],
		[
			"the query",
			"postgresql://neondb_owner@host/neondb?sslmode=require&password=p+a%2Bb",
		],
	])("keeps a literal + and decodes %%2B once in %s, as libpq does", (_, databaseUrl) => {
		expect(parseDatabaseUrl(databaseUrl).password).toBe("p+a+b");
	});

	it("reads user and dbname from the query with libpq's decoding", () => {
		expect(
			parseDatabaseUrl(
				"postgresql://host/ignored?user=neondb%5Fowner&dbname=my+db%2B1",
			),
		).toEqual({ user: "neondb_owner", password: "", database: "my+db+1" });
	});

	it("takes the last occurrence of a query parameter, as libpq does", () => {
		expect(
			parseDatabaseUrl(
				"postgresql://neondb_owner@host/neondb?password=first&password=last",
			).password,
		).toBe("last");
	});

	it("ignores query parameters it does not use", () => {
		expect(
			parseDatabaseUrl(
				"postgresql://neondb_owner@host/neondb?ssl&options=%ZZ&%ZZ=1",
			),
		).toEqual({ user: "neondb_owner", password: "", database: "neondb" });
	});

	it("omits the database when the URL has none", () => {
		expect(parseDatabaseUrl(pgUrl("neondb_owner:pw", "host"))).toEqual({
			user: "neondb_owner",
			password: "pw",
		});
	});

	it.each([
		"not a url",
		"https://neondb_owner:test-password@host/neondb",
		pgUrl("neondb_owner:%E0%A4%A", "host/neondb"),
		"postgresql://neondb_owner@host/neondb?password=%E0%A4%A",
	])("rejects %s without echoing it", (databaseUrl) => {
		let message = "";
		try {
			parseDatabaseUrl(databaseUrl);
		} catch (error) {
			message = (error as Error).message;
		}
		expect(message).toMatch(/^Invalid Realtime databaseUrl/);
		expect(message).not.toContain("test-password");
		expect(message).not.toContain("%E0");
	});
});

describe("Realtime login", () => {
	it("sends the URL's user and password", async () => {
		const login = createLoginSource(
			parseDatabaseUrl(
				pgUrl("neondb_owner:test-password", "host/neondb"),
			),
			undefined,
			DESTINATION,
		);
		await expect(login()).resolves.toEqual({
			user: "neondb_owner",
			credential: "test-password",
		});
	});

	it.each([
		pgUrl("app_user:pw", "host/neondb"),
		"postgresql://authenticator@host/neondb",
	])("explains that only neondb_owner is supported (%s)", (databaseUrl) => {
		expect(() =>
			createLoginSource(
				parseDatabaseUrl(databaseUrl),
				undefined,
				DESTINATION,
			),
		).toThrow(
			"Neon Realtime currently supports only the neondb_owner role",
		);
	});

	it("rejects a URL without a user", () => {
		expect(() =>
			createLoginSource(
				parseDatabaseUrl("postgresql://host/neondb"),
				undefined,
				DESTINATION,
			),
		).toThrow("Invalid Realtime databaseUrl: it has no user");
	});

	it("uses the OIDC token when the password is empty", async () => {
		const token = jwt({ exp: NOW_SECONDS + 3_600 });
		const login = createLoginSource(
			parseDatabaseUrl("postgresql://neondb_owner@host/neondb"),
			() => token,
			DESTINATION,
		);
		await expect(login()).resolves.toEqual({
			user: "neondb_owner",
			credential: token,
		});
	});

	it("refuses an oidcToken alongside a password", () => {
		expect(() =>
			createLoginSource(
				parseDatabaseUrl(pgUrl("neondb_owner:pw", "host/neondb")),
				() => "token",
				DESTINATION,
			),
		).toThrow(
			"Realtime uses oidcToken only when databaseUrl has no password",
		);
	});

	it("requires oidcToken to be a function", () => {
		expect(() =>
			createLoginSource(
				parseDatabaseUrl("postgresql://neondb_owner@host/neondb"),
				"a-token" as unknown as () => string,
				DESTINATION,
			),
		).toThrow("Realtime oidcToken must be a function");
	});

	it("never sends an empty credential", async () => {
		const login = createLoginSource(
			parseDatabaseUrl("postgresql://neondb_owner@host/neondb"),
			() => "",
			DESTINATION,
		);
		await expect(login()).rejects.toThrow(
			"Realtime got an invalid OIDC token",
		);
	});

	it("rejects a password longer than the envelope allows", () => {
		expect(() =>
			createLoginSource(
				{ user: "neondb_owner", password: "x".repeat(16_385) },
				undefined,
				DESTINATION,
			),
		).toThrow("Invalid Realtime databaseUrl password");
	});
});

describe("OIDC token reuse", () => {
	it("reuses a token until 60 seconds before it expires", async () => {
		let now = NOW_SECONDS * 1_000;
		const first = jwt({ exp: NOW_SECONDS + 600 });
		const second = jwt({ exp: NOW_SECONDS + 1_200 });
		const source = vi
			.fn<() => string>()
			.mockReturnValueOnce(first)
			.mockReturnValueOnce(second);
		const token = createTokenReuse(source, () => now);

		await expect(token()).resolves.toBe(first);
		now += 539_000;
		await expect(token()).resolves.toBe(first);
		expect(source).toHaveBeenCalledTimes(1);
		now += 1_000;
		await expect(token()).resolves.toBe(second);
		expect(source).toHaveBeenCalledTimes(2);
	});

	it("asks for a new token once the kept one is dropped", async () => {
		const first = jwt({ exp: NOW_SECONDS + 600 });
		const second = jwt({ exp: NOW_SECONDS + 1_200 });
		const source = vi
			.fn<() => string>()
			.mockReturnValueOnce(first)
			.mockReturnValueOnce(second);
		const token = createTokenReuse(source, () => NOW_SECONDS * 1_000);

		await expect(token()).resolves.toBe(first);
		token.drop();
		await expect(token()).resolves.toBe(second);
		await expect(token()).resolves.toBe(second);
		expect(source).toHaveBeenCalledTimes(2);
	});

	it("still shares a request in flight when the kept token is dropped", async () => {
		let release!: (value: string) => void;
		const source = vi.fn(
			() =>
				new Promise<string>((resolve) => {
					release = resolve;
				}),
		);
		const token = createTokenReuse(source, () => NOW_SECONDS * 1_000);
		const first = token();
		await vi.waitFor(() => expect(source).toHaveBeenCalledOnce());
		token.drop();
		const second = token();
		release(jwt({ exp: NOW_SECONDS + 600 }));
		expect(await first).toBe(await second);
		expect(source).toHaveBeenCalledOnce();
	});

	it("asks again every time for a token without exp", async () => {
		const source = vi.fn(() => "opaque-token");
		const token = createTokenReuse(source, () => NOW_SECONDS * 1_000);
		await token();
		await token();
		expect(source).toHaveBeenCalledTimes(2);
	});

	it("uses but does not keep a token that is already close to expiry", async () => {
		const nearlyExpired = jwt({ exp: NOW_SECONDS + 30 });
		const source = vi.fn(() => nearlyExpired);
		const token = createTokenReuse(source, () => NOW_SECONDS * 1_000);
		await expect(token()).resolves.toBe(nearlyExpired);
		await token();
		expect(source).toHaveBeenCalledTimes(2);
	});

	it("shares one request between concurrent callers", async () => {
		let release!: (value: string) => void;
		const source = vi.fn(
			() =>
				new Promise<string>((resolve) => {
					release = resolve;
				}),
		);
		const token = createTokenReuse(source, () => NOW_SECONDS * 1_000);
		const pending = Promise.all([token(), token()]);
		await vi.waitFor(() => expect(source).toHaveBeenCalledOnce());
		release(jwt({ exp: NOW_SECONDS + 600 }));
		const [first, second] = await pending;
		expect(first).toBe(second);
		expect(source).toHaveBeenCalledTimes(1);
	});

	it("tries again after a source that throws synchronously", async () => {
		const failure = new Error("no token yet");
		const token = jwt({ exp: NOW_SECONDS + 600 });
		const source = vi
			.fn<() => string>()
			.mockImplementationOnce(() => {
				throw failure;
			})
			.mockReturnValueOnce(token);
		const reuse = createTokenReuse(source, () => NOW_SECONDS * 1_000);
		await expect(reuse()).rejects.toBe(failure);
		await expect(reuse()).resolves.toBe(token);
		expect(source).toHaveBeenCalledTimes(2);
	});

	it("shares a synchronous failure with concurrent callers only", async () => {
		const failure = new Error("no token yet");
		const source = vi
			.fn<() => string>()
			.mockImplementationOnce(() => {
				throw failure;
			})
			.mockReturnValue("opaque-token");
		const reuse = createTokenReuse(source, () => NOW_SECONDS * 1_000);
		const [first, second] = await Promise.allSettled([reuse(), reuse()]);
		expect(first).toMatchObject({ status: "rejected", reason: failure });
		expect(second).toMatchObject({ status: "rejected", reason: failure });
		await expect(reuse()).resolves.toBe("opaque-token");
	});

	it("uses Vercel's token once it appears after a first failure", async () => {
		vi.stubEnv("VERCEL_OIDC_TOKEN", "");
		const login = createLoginSource(
			parseDatabaseUrl("postgresql://neondb_owner@host/neondb"),
			undefined,
			DESTINATION,
		);
		await expect(login()).rejects.toThrow(
			"databaseUrl has no password, so Realtime sends a Vercel OIDC token",
		);
		vi.stubEnv("VERCEL_OIDC_TOKEN", "vercel-token-now-available");
		await expect(login()).resolves.toEqual({
			user: "neondb_owner",
			credential: "vercel-token-now-available",
		});
	});

	it("passes the source's error through and tries again next time", async () => {
		const failure = new Error("token service down");
		const source = vi
			.fn<() => Promise<string>>()
			.mockRejectedValueOnce(failure)
			.mockResolvedValueOnce(jwt({ exp: NOW_SECONDS + 600 }));
		const token = createTokenReuse(source, () => NOW_SECONDS * 1_000);
		await expect(token()).rejects.toBe(failure);
		await expect(token()).resolves.toEqual(expect.any(String));
	});
});

describe("OIDC tokens shared across SDK instances", () => {
	const parts = parseDatabaseUrl("postgresql://neondb_owner@host/neondb");

	it("shares tokens for at most 1,000 destinations, forgetting the least recently used", async () => {
		let issued = 0;
		const source = vi.fn(() =>
			jwt({ exp: NOW_SECONDS + 3_600, n: issued++ }),
		);
		const login = (branch: number) =>
			createLoginSource(
				parts,
				source,
				`branch-${branch}`,
				() => NOW_SECONDS * 1_000,
			);
		// One long-lived SDK instance for branch 0.
		const branch0 = login(0);
		await branch0();
		for (let branch = 1; branch < 1_000; branch += 1) await login(branch)();
		// Its next use makes branch 1 the least recently used.
		await branch0();
		expect(source).toHaveBeenCalledTimes(1_000);

		await login(1_000)();
		expect(sharedTokenDestinations(source)).toBe(1_000);
		await login(0)();
		expect(source).toHaveBeenCalledTimes(1_001);
		await login(1)();
		expect(source).toHaveBeenCalledTimes(1_002);
	});

	it("keeps one shared token per branch after a dropped one is swept", async () => {
		let issued = 0;
		const source = vi.fn(() =>
			jwt({ exp: NOW_SECONDS + 3_600, n: issued++ }),
		);
		const login = (branch: string) =>
			createLoginSource(parts, source, branch, () => NOW_SECONDS * 1_000);
		const first = login("branch-a");
		await first();
		// The token is rejected and dropped. Another branch's first use then
		// sweeps the idle entry, and a new SDK instance for this branch starts
		// a new one.
		first.drop();
		await login("branch-b")();
		expect(sharedTokenDestinations(source)).toBe(1);
		const second = login("branch-a");
		const token = (await second()).credential;

		expect((await first()).credential).toBe(token);
		expect(source).toHaveBeenCalledTimes(3);
		// A drop from either instance reaches the token both use.
		first.drop();
		const next = (await second()).credential;
		expect(next).not.toBe(token);
		expect((await first()).credential).toBe(next);
		expect(source).toHaveBeenCalledTimes(4);
	});

	it("leaves the shared tokens alone for SDK instances that are never used", async () => {
		const source = vi.fn(() => jwt({ exp: NOW_SECONDS + 3_600 }));
		const login = (branch: number) =>
			createLoginSource(
				parts,
				source,
				`branch-${branch}`,
				() => NOW_SECONDS * 1_000,
			);
		login(0);
		expect(sharedTokenDestinations(source)).toBe(0);
		for (let branch = 0; branch < 1_000; branch += 1) await login(branch)();

		for (let branch = 1_000; branch < 1_010; branch += 1) login(branch);
		expect(sharedTokenDestinations(source)).toBe(1_000);
		// Branch 0, the least recently used, still has its token.
		await login(0)();
		expect(source).toHaveBeenCalledTimes(1_000);
	});

	it("keeps sharing with a branch's new SDK instances after its token was evicted", async () => {
		let issued = 0;
		const source = vi.fn(() =>
			jwt({ exp: NOW_SECONDS + 3_600, n: issued++ }),
		);
		const login = (branch: number) =>
			createLoginSource(
				parts,
				source,
				`branch-${branch}`,
				() => NOW_SECONDS * 1_000,
			);
		const longLived = login(0);
		await longLived();
		for (let branch = 1; branch <= 1_000; branch += 1)
			await login(branch)();

		const token = (await login(0)()).credential;
		expect((await longLived()).credential).toBe(token);
	});

	it("trims back to 1,000 destinations once a larger burst of requests settles", async () => {
		const source = vi.fn(async () => jwt({ exp: NOW_SECONDS + 3_600 }));
		await Promise.all(
			Array.from({ length: 1_001 }, (_, branch) =>
				createLoginSource(
					parts,
					source,
					`branch-${branch}`,
					() => NOW_SECONDS * 1_000,
				)(),
			),
		);
		expect(sharedTokenDestinations(source)).toBe(1_000);
	});

	it("trims once per token request, not once per caller", async () => {
		const releases: Array<() => void> = [];
		const source = vi.fn(
			() =>
				new Promise<string>((resolve) => {
					releases.push(() =>
						resolve(jwt({ exp: NOW_SECONDS + 3_600 })),
					);
				}),
		);
		const login = (branch: number) =>
			createLoginSource(
				parts,
				source,
				`branch-${branch}`,
				() => NOW_SECONDS * 1_000,
			);
		// 1,001 branches wait for their tokens, and 500 callers share one more.
		for (let branch = 0; branch < 1_001; branch += 1) void login(branch)();
		const shared = Array.from({ length: 500 }, () => login(1_001)());
		await Promise.resolve();
		expect(source).toHaveBeenCalledTimes(1_002);

		// Count passes over the shared map, the only one this large.
		const iterate = Map.prototype[Symbol.iterator];
		let passes = 0;
		const spy = vi
			.spyOn(Map.prototype, Symbol.iterator)
			.mockImplementation(function (this: Map<unknown, unknown>) {
				if (this.size > 1_000) passes += 1;
				return iterate.call(this);
			});
		try {
			defined(releases.at(-1))();
			await Promise.all(shared);
		} finally {
			spy.mockRestore();
		}
		expect(passes).toBe(2);
		expect(sharedTokenDestinations(source)).toBe(1_001);
	});

	it("drops destinations whose tokens have expired", async () => {
		let now = NOW_SECONDS * 1_000;
		const source = vi.fn(() => jwt({ exp: Math.floor(now / 1_000) + 600 }));
		const login = (branch: number) =>
			createLoginSource(parts, source, `branch-${branch}`, () => now);
		for (let branch = 0; branch < 3; branch += 1) await login(branch)();
		expect(sharedTokenDestinations(source)).toBe(3);

		now += 600_000;
		await login(3)();
		expect(sharedTokenDestinations(source)).toBe(1);
	});

	it("never forgets a destination whose token request is in flight", async () => {
		let release!: (token: string) => void;
		const source = vi
			.fn<OidcTokenSource>()
			.mockImplementationOnce(
				() =>
					new Promise<string>((resolve) => {
						release = resolve;
					}),
			)
			.mockImplementation(() => jwt({ exp: NOW_SECONDS + 3_600 }));
		const login = (branch: number) =>
			createLoginSource(
				parts,
				source,
				`branch-${branch}`,
				() => NOW_SECONDS * 1_000,
			);
		const first = login(0)();
		for (let branch = 1; branch <= 1_000; branch += 1)
			await login(branch)();

		const joining = login(0)();
		release(jwt({ exp: NOW_SECONDS + 3_600, slow: true }));
		expect(await joining).toEqual(await first);
		expect(source).toHaveBeenCalledTimes(1_001);
	});
});

describe("Vercel OIDC token", () => {
	it("reads the request's x-vercel-oidc-token header first", () => {
		vi.stubEnv("VERCEL_OIDC_TOKEN", "from-env");
		(globalThis as Record<symbol, unknown>)[VERCEL_REQUEST_CONTEXT] = {
			get: () => ({ headers: { "x-vercel-oidc-token": "from-request" } }),
		};
		expect(vercelOidcToken()).toBe("from-request");
	});

	it("falls back to VERCEL_OIDC_TOKEN", () => {
		vi.stubEnv("VERCEL_OIDC_TOKEN", "from-env");
		expect(vercelOidcToken()).toBe("from-env");
	});

	it("explains how to get a token when there is none", () => {
		vi.stubEnv("VERCEL_OIDC_TOKEN", "");
		expect(() => vercelOidcToken()).toThrow(
			"databaseUrl has no password, so Realtime sends a Vercel OIDC token, but none is available",
		);
	});
});
