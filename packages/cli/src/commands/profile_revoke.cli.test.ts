/**
 * Revoking the API key a profile held, through the built CLI: when `profile create` replaces it,
 * and when `profile remove` drops it.
 *
 * `profile create --api-key` runs the same retirement as `--mint` once the new key is stored;
 * `--mint` itself needs a browser sign-in. A local Neon API answers each revoke the way
 * production does for a live key, a key that was already revoked (401), and a server error.
 */

import { fork } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import strip from "strip-ansi";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

type Seen = { method: string; path: string; token: string };
type RevokeAnswer = "revoke" | "unauthenticated" | "server-error";

type FakeApi = {
	url: string;
	seen: Seen[];
	answerRevoke: (answer: RevokeAnswer) => void;
	stop: () => Promise<void>;
};

const startApi = async (): Promise<FakeApi> => {
	const seen: Seen[] = [];
	let revokeAnswer: RevokeAnswer = "revoke";
	const server: Server = createServer((req, res) => {
		const path = new URL(req.url ?? "/", "http://localhost").pathname;
		const method = req.method ?? "GET";
		seen.push({
			method,
			path,
			token: (req.headers.authorization ?? "").replace(/^Bearer\s+/i, ""),
		});
		const reply = (status: number, body: unknown) => {
			res.writeHead(status, { "content-type": "application/json" });
			res.end(JSON.stringify(body));
		};
		if (path === "/auth") {
			return reply(200, {
				account_id: "user-1",
				auth_method: "api_key_user",
			});
		}
		if (path === "/users/me") {
			return reply(200, { id: "user-1", email: "user@example.com" });
		}
		const revoke = /^(?:\/organizations\/[^/]+)?\/api_keys\/(\d+)$/.exec(
			path,
		);
		if (revoke && method === "DELETE") {
			if (revokeAnswer === "unauthenticated") {
				return reply(401, {
					message: "supplied credentials do not pass authentication",
				});
			}
			if (revokeAnswer === "server-error") {
				return reply(500, { message: "Internal Server Error." });
			}
			return reply(200, { id: Number(revoke[1]), revoked: true });
		}
		reply(404, { message: "Not Found" });
	});
	await new Promise<void>((resolve) =>
		server.listen(0, "127.0.0.1", resolve),
	);
	return {
		url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		seen,
		answerRevoke: (answer) => {
			revokeAnswer = answer;
		},
		stop: () =>
			new Promise((resolve, reject) =>
				server.close((err) => (err ? reject(err) : resolve())),
			),
	};
};

let api: FakeApi;
let configDir = "";

beforeEach(async () => {
	api = await startApi();
	configDir = mkdtempSync(join(tmpdir(), "neon-profile-revoke-"));
});

afterEach(async () => {
	rmSync(configDir, { recursive: true, force: true });
	await api.stop();
});

const storeOldKey = (extra: Record<string, unknown> = {}): void => {
	writeFileSync(
		join(configDir, "credentials.json"),
		JSON.stringify({
			type: "api_key",
			api_key: "napi_old",
			key_id: 7,
			...extra,
		}),
		{ mode: 0o600 },
	);
};

type Run = { code: number | null; stdout: string; stderr: string };

/** `withHostFlag: false` leaves the host to the profile's recorded `apiHost`. */
const runCli = (args: string[], { withHostFlag = true } = {}): Promise<Run> =>
	new Promise((resolve, reject) => {
		const cp = fork(
			join(process.cwd(), "./dist/cli.js"),
			[
				"--config-dir",
				configDir,
				"--context-file",
				join(configDir, ".neon"),
				...(withHostFlag ? ["--api-host", api.url] : []),
				"--no-analytics",
				...args,
			],
			{
				stdio: "pipe",
				env: {
					PATH: process.env.PATH ?? "",
					HOME: configDir,
					CI: "true",
					FORCE_COLOR: "false",
				},
			},
		);
		cp.stdin?.end();
		let stdout = "";
		let stderr = "";
		cp.stdout?.on("data", (d: Buffer) => {
			stdout += d.toString();
		});
		cp.stderr?.on("data", (d: Buffer) => {
			stderr += d.toString();
		});
		cp.on("error", reject);
		cp.on("close", (code) =>
			resolve({ code, stdout: strip(stdout), stderr: strip(stderr) }),
		);
	});

const replaceDefault = () =>
	runCli(["profile", "create", "DEFAULT", "--api-key", "napi_new"]);

/** Every output line about key 7, so a repeated warning shows up as a second entry. */
const linesAboutKey7 = (run: Run) =>
	`${run.stdout}\n${run.stderr}`
		.split("\n")
		.filter((line) => /(id|key|revoke) 7\b/.test(line));

describe("profile create, replacing a minted key", () => {
	test("a key that was already revoked gets one line saying so", async () => {
		storeOldKey();
		api.answerRevoke("unauthenticated");

		const run = await replaceDefault();

		expect(run.code).toBe(0);
		expect(api.seen).toContainEqual({
			method: "DELETE",
			path: "/api_keys/7",
			token: "napi_old",
		});
		expect(linesAboutKey7(run)).toEqual([
			`The key it replaces (id 7) was already invalid on ${new URL(api.url).host}; nothing to revoke there`,
		]);
	});

	test("a live key is revoked without a warning", async () => {
		storeOldKey();

		const run = await replaceDefault();

		expect(run.code).toBe(0);
		expect(linesAboutKey7(run)).toEqual([
			"Revoked the key it replaces (id 7)",
		]);
	});

	test("a failed revoke warns once, with a command that revokes it", async () => {
		storeOldKey();
		api.answerRevoke("server-error");

		const run = await replaceDefault();

		expect(run.code).toBe(0);
		expect(linesAboutKey7(run)).toEqual([
			"WARNING: Could not revoke the key it replaces (id 7): Internal Server Error. It may still be live. Remove it with: neon api-keys revoke 7",
		]);

		api.answerRevoke("revoke");
		const followUp = await runCli(["api-keys", "revoke", "7"]);
		expect(followUp.code).toBe(0);
		expect(api.seen.at(-1)).toEqual({
			method: "DELETE",
			path: "/api_keys/7",
			token: "napi_new",
		});
	});

	test("the command for an organization key names its organization", async () => {
		storeOldKey({ org_id: "org-1" });
		api.answerRevoke("server-error");

		const run = await replaceDefault();

		expect(run.code).toBe(0);
		expect(api.seen).toContainEqual({
			method: "DELETE",
			path: "/organizations/org-1/api_keys/7",
			token: "napi_old",
		});
		expect(linesAboutKey7(run)).toEqual([
			"WARNING: Could not revoke the key it replaces (id 7): Internal Server Error. It may still be live. Remove it with: neon api-keys revoke 7 --org-id org-1",
		]);
	});
});

describe("profile create, replacing a named profile's minted key", () => {
	test("the command names the profile, so it runs with the replacement at its host", async () => {
		writeFileSync(
			join(configDir, "profiles.json"),
			JSON.stringify({
				version: 1,
				profiles: {
					work: {
						credentials: "credentials.work.json",
						apiHost: api.url,
					},
				},
			}),
			{ mode: 0o600 },
		);
		writeFileSync(
			join(configDir, "credentials.work.json"),
			JSON.stringify({ type: "api_key", api_key: "napi_old", key_id: 7 }),
			{ mode: 0o600 },
		);
		api.answerRevoke("server-error");

		const run = await runCli(
			["profile", "create", "work", "--api-key", "napi_new"],
			{ withHostFlag: false },
		);

		expect(run.code).toBe(0);
		expect(linesAboutKey7(run)).toEqual([
			"WARNING: Could not revoke the key it replaces (id 7): Internal Server Error. It may still be live. Remove it with: neon api-keys revoke 7 --profile work",
		]);

		api.answerRevoke("revoke");
		const followUp = await runCli(
			["api-keys", "revoke", "7", "--profile", "work"],
			{ withHostFlag: false },
		);
		expect(followUp.code).toBe(0);
		expect(api.seen.at(-1)).toEqual({
			method: "DELETE",
			path: "/api_keys/7",
			token: "napi_new",
		});
	});
});

describe("profile remove", () => {
	test("a key that was already revoked gets one line saying so", async () => {
		storeOldKey();
		api.answerRevoke("unauthenticated");

		const run = await runCli(["profile", "remove", "DEFAULT", "--yes"]);

		expect(run.code).toBe(0);
		expect(linesAboutKey7(run)).toEqual([
			`The API key (id 7) was already invalid on ${new URL(api.url).host}; nothing to revoke there`,
		]);
	});

	test("a failed revoke warns once, with the reason", async () => {
		storeOldKey();
		api.answerRevoke("server-error");

		const run = await runCli(["profile", "remove", "DEFAULT", "--yes"]);

		expect(run.code).toBe(0);
		expect(linesAboutKey7(run)).toEqual([
			"WARNING: Could not revoke the API key (id 7): Internal Server Error. It may still be live. Remove it with: neon api-keys revoke 7",
		]);
	});
});
