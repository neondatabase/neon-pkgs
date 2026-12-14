import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import {
	createServer,
	type IncomingMessage,
	type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn as spawnPty } from "node-pty";
import stripAnsi from "strip-ansi";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
	readClaimableCredentials,
	writeClaimableCredentials,
} from "./claimable/state.js";
import { applyContext, readContextFile } from "./context.js";
import { matchErrorCode } from "./errors.js";

const CLI_PATH = join(process.cwd(), "dist/cli.js");

const cleanups: Array<() => void> = [];

beforeAll(() => {
	const spawnHelper = join(
		process.cwd(),
		"node_modules",
		"node-pty",
		"prebuilds",
		`${process.platform}-${process.arch}`,
		"spawn-helper",
	);
	if (existsSync(spawnHelper)) {
		chmodSync(spawnHelper, 0o755);
	}
});

afterEach(() => {
	while (cleanups.length > 0) {
		cleanups.shift()?.();
	}
});

const makeTempDir = (prefix: string): string => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
};

type ApiRequest = {
	method: string;
	path: string;
	query: URLSearchParams;
};

const startApiServer = async (
	handler: (
		req: ApiRequest,
		send: (status: number, body: unknown) => void,
	) => void,
): Promise<{ apiHost: string; requests: ApiRequest[] }> => {
	const requests: ApiRequest[] = [];
	const server = createServer((req: IncomingMessage, res: ServerResponse) => {
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		const entry: ApiRequest = {
			method: req.method ?? "GET",
			path: url.pathname,
			query: url.searchParams,
		};
		requests.push(entry);
		handler(entry, (status, body) => {
			res.writeHead(status, { "content-type": "application/json" });
			res.end(JSON.stringify(body));
		});
	});
	await new Promise<void>((resolve) =>
		server.listen(0, "127.0.0.1", resolve),
	);
	cleanups.push(() => {
		server.closeAllConnections();
		server.close();
	});
	const { port } = server.address() as AddressInfo;
	return { apiHost: `http://127.0.0.1:${port}`, requests };
};

type PtyRunResult = {
	code: number;
	stdout: string;
	stderr: string;
	ptyOutput: string;
};

const runInPty = (options: {
	mode: "stdin-tty-stdout-pipe" | "stdin-pipe-stdout-tty" | "full-tty";
	args: string[];
	cwd?: string;
	env?: Record<string, string>;
}): Promise<PtyRunResult> => {
	const captureDir = makeTempDir("neon-pty-capture-");
	const outFile = join(captureDir, "stdout.txt");
	const errFile = join(captureDir, "stderr.txt");
	const env: Record<string, string> = {
		PATH: process.env.PATH ?? "",
		HOME: captureDir,
		TERM: "xterm-256color",
		...options.env,
	};
	delete env.CI;

	let script: string;
	switch (options.mode) {
		case "stdin-tty-stdout-pipe":
			// Stdin stays attached to the pty; stdout and stderr are redirected to files.
			script =
				'node=$1; cli=$2; out=$3; err=$4; shift 4; exec "$node" "$cli" "$@" > "$out" 2> "$err"';
			break;
		case "stdin-pipe-stdout-tty":
			// Stdin comes from /dev/null (non-TTY); stdout stays attached to the pty.
			script =
				'node=$1; cli=$2; out=$3; err=$4; shift 4; exec "$node" "$cli" "$@" < /dev/null 2> "$err"';
			break;
		case "full-tty":
			// Both stdin and stdout stay attached to the pty; stderr is captured to a file.
			script =
				'node=$1; cli=$2; out=$3; err=$4; shift 4; exec "$node" "$cli" "$@" 2> "$err"';
			break;
	}

	return new Promise((resolve, reject) => {
		let ptyOutput = "";
		const term = spawnPty(
			"/bin/sh",
			[
				"-c",
				script,
				"sh",
				process.execPath,
				CLI_PATH,
				outFile,
				errFile,
				"--no-analytics",
				...options.args,
			],
			{
				name: "xterm-256color",
				cols: 120,
				rows: 40,
				cwd: options.cwd ?? captureDir,
				env,
			},
		);
		const timer = setTimeout(() => {
			term.kill();
			reject(
				new Error(
					`CLI timed out in ${options.mode} mode: neon ${options.args.join(" ")}`,
				),
			);
		}, 15_000);
		term.onData((chunk) => {
			ptyOutput += chunk;
		});
		term.onExit(({ exitCode }) => {
			clearTimeout(timer);
			const stdout =
				options.mode === "stdin-tty-stdout-pipe"
					? existsSync(outFile)
						? stripAnsi(readFileSync(outFile, "utf8"))
						: ""
					: stripAnsi(ptyOutput);
			const stderr = existsSync(errFile)
				? stripAnsi(readFileSync(errFile, "utf8"))
				: "";
			resolve({
				code: exitCode,
				stdout,
				stderr,
				ptyOutput: stripAnsi(ptyOutput),
			});
		});
	});
};

const extractErrorMessage = (stderr: string): string | undefined => {
	const line = stderr
		.split("\n")
		.find((entry) => entry.startsWith("ERROR: "));
	return line?.slice("ERROR: ".length);
};

const git = (cwd: string, args: string[]) =>
	execFileSync("git", args, {
		cwd,
		stdio: "pipe",
		env: {
			...process.env,
			GIT_AUTHOR_NAME: "Test",
			GIT_AUTHOR_EMAIL: "test@example.com",
			GIT_COMMITTER_NAME: "Test",
			GIT_COMMITTER_EMAIL: "test@example.com",
		},
	});

describe("half-TTY: stdin is a TTY, stdout is piped", {
	timeout: 15_000,
}, () => {
	it("projects update --enable-logical-replication refuses without leaking ANSI to stdout", async () => {
		const dir = makeTempDir("neon-half-tty-proj-");
		const { apiHost, requests } = await startApiServer((_req, send) => {
			send(200, { project: { id: "proj-1", name: "test" } });
		});

		const result = await runInPty({
			mode: "stdin-tty-stdout-pipe",
			args: [
				"projects",
				"update",
				"proj-1",
				"--enable-logical-replication",
				"--api-host",
				apiHost,
				"--api-key",
				"test-key",
				"--config-dir",
				join(dir, "config"),
				"--context-file",
				join(dir, ".neon"),
			],
		});

		expect(result.code).toBe(1);
		expect(result.stdout).toBe("");
		const message = extractErrorMessage(result.stderr);
		expect(message).toBe(
			"No interactive terminal. Enabling logical replication requires confirmation; re-run interactively or pass --yes.",
		);
		expect(matchErrorCode(message)).toBe("NON_INTERACTIVE");
		expect(requests).toHaveLength(0);
	});

	it("claim delete refuses without leaking ANSI to stdout and keeps credentials intact", async () => {
		const dir = makeTempDir("neon-half-tty-claim-");
		const configDir = join(dir, "config");
		mkdirSync(configDir);
		const projectId = "quiet-fog-12345678";
		writeClaimableCredentials(configDir, {
			version: 1,
			origin: "https://claimable.neon.tech",
			registrationId: "reg_1",
			projectId,
			branchId: "br-main-12345678",
			identityAssertion: "assertion",
			expiresAt: "2099-01-01T00:00:00.000Z",
			assertionExpires: 4_000_000_000,
		});

		const result = await runInPty({
			mode: "stdin-tty-stdout-pipe",
			args: [
				"claim",
				"delete",
				projectId,
				"--config-dir",
				configDir,
				"--context-file",
				join(dir, ".neon"),
			],
		});

		expect(result.code).toBe(1);
		expect(result.stdout).toBe("");
		const message = extractErrorMessage(result.stderr);
		expect(message).toBe(
			"No interactive terminal. Deleting a claimable project requires confirmation; re-run interactively or pass --yes.",
		);
		expect(matchErrorCode(message)).toBe("NON_INTERACTIVE");
		expect(readClaimableCredentials(configDir, projectId)).not.toBeNull();
	});

	it("profile remove refuses without leaking ANSI to stdout and keeps the profile intact", async () => {
		const dir = makeTempDir("neon-half-tty-profile-");
		const configDir = join(dir, "config");
		mkdirSync(configDir);
		writeFileSync(
			join(configDir, "credentials.work.json"),
			JSON.stringify({ type: "api_key", api_key: "napi_secret" }),
			{ mode: 0o600 },
		);
		writeFileSync(
			join(configDir, "profiles.json"),
			JSON.stringify({
				version: 1,
				profiles: { work: { credentials: "credentials.work.json" } },
			}),
			{ mode: 0o600 },
		);

		const result = await runInPty({
			mode: "stdin-tty-stdout-pipe",
			args: ["profile", "remove", "work", "--config-dir", configDir],
		});

		expect(result.code).toBe(1);
		expect(result.stdout).toBe("");
		const message = extractErrorMessage(result.stderr);
		expect(message).toBe(
			"No interactive terminal. Removing a profile requires confirmation; re-run interactively or pass --yes.",
		);
		expect(matchErrorCode(message)).toBe("NON_INTERACTIVE");
		expect(existsSync(join(configDir, "credentials.work.json"))).toBe(true);
	});
});

describe("half-TTY: stdin is piped, stdout is a TTY", {
	timeout: 15_000,
}, () => {
	it("bootstrap without --template fails fast with NON_INTERACTIVE", async () => {
		const dir = makeTempDir("neon-half-tty-bootstrap-");
		const result = await runInPty({
			mode: "stdin-pipe-stdout-tty",
			cwd: dir,
			args: [
				"bootstrap",
				"--config-dir",
				join(dir, "config"),
				"--context-file",
				join(dir, ".neon"),
			],
		});

		expect(result.code).toBe(1);
		const message = extractErrorMessage(result.stderr);
		expect(message).toMatch(
			/^No interactive terminal\. No template selected; pass --template <id>\./,
		);
		expect(matchErrorCode(message)).toBe("NON_INTERACTIVE");
	});

	it("checkout without a branch fails fast with NON_INTERACTIVE", async () => {
		const dir = makeTempDir("neon-half-tty-checkout-branch-");
		const { apiHost } = await startApiServer((req, send) => {
			if (req.path === "/projects/proj-1/branches") {
				send(200, {
					branches: [
						{
							id: "br-main",
							project_id: "proj-1",
							name: "main",
							default: true,
							protected: false,
						},
					],
				});
				return;
			}
			send(404, { message: "not found" });
		});

		const result = await runInPty({
			mode: "stdin-pipe-stdout-tty",
			args: [
				"checkout",
				"--project-id",
				"proj-1",
				"--api-host",
				apiHost,
				"--api-key",
				"test-key",
				"--config-dir",
				join(dir, "config"),
				"--context-file",
				join(dir, ".neon"),
			],
		});

		expect(result.code).toBe(1);
		const message = extractErrorMessage(result.stderr);
		expect(message).toMatch(
			/^No interactive terminal\. Pass a branch name/,
		);
		expect(matchErrorCode(message)).toBe("NON_INTERACTIVE");
	});

	it("checkout without a project fails fast with NON_INTERACTIVE", async () => {
		const dir = makeTempDir("neon-half-tty-checkout-proj-");
		const { apiHost } = await startApiServer((req, send) => {
			if (req.path === "/users/me/organizations") {
				send(200, { organizations: [] });
				return;
			}
			if (req.path === "/projects" || req.path === "/projects/shared") {
				send(200, { projects: [] });
				return;
			}
			send(404, { message: "not found" });
		});

		const result = await runInPty({
			mode: "stdin-pipe-stdout-tty",
			args: [
				"checkout",
				"main",
				"--api-host",
				apiHost,
				"--api-key",
				"test-key",
				"--config-dir",
				join(dir, "config"),
				"--context-file",
				join(dir, ".neon"),
			],
		});

		expect(result.code).toBe(1);
		const message = extractErrorMessage(result.stderr);
		expect(message).toMatch(
			/^No interactive terminal\. Could not determine which Neon project/,
		);
		expect(matchErrorCode(message)).toBe("NON_INTERACTIVE");
	});

	it("checkout with a missing branch name fails without hanging on a create prompt", async () => {
		const dir = makeTempDir("neon-half-tty-checkout-missing-");
		const { apiHost } = await startApiServer((req, send) => {
			if (req.path === "/projects/proj-1/branches") {
				send(200, {
					branches: [
						{
							id: "br-main",
							project_id: "proj-1",
							name: "main",
							default: true,
							protected: false,
						},
					],
				});
				return;
			}
			send(404, { message: "not found" });
		});

		const result = await runInPty({
			mode: "stdin-pipe-stdout-tty",
			args: [
				"checkout",
				"does-not-exist",
				"--project-id",
				"proj-1",
				"--api-host",
				apiHost,
				"--api-key",
				"test-key",
				"--config-dir",
				join(dir, "config"),
				"--context-file",
				join(dir, ".neon"),
			],
		});

		expect(result.code).toBe(1);
		expect(result.stderr).toContain("Branch does-not-exist not found.");
		expect(result.stderr).toContain("Pass --create to create it.");
	});

	it("config init writes starter neon.ts cleanly without EOF-aborting", async () => {
		const dir = makeTempDir("neon-half-tty-config-init-");
		const result = await runInPty({
			mode: "stdin-pipe-stdout-tty",
			cwd: dir,
			args: [
				"config",
				"init",
				"--no-install",
				"--config-dir",
				join(dir, "config"),
				"--context-file",
				join(dir, ".neon"),
			],
		});

		expect(result.code).toBe(0);
		expect(existsSync(join(dir, "neon.ts"))).toBe(true);
		expect(readFileSync(join(dir, "neon.ts"), "utf8")).toContain(
			"@neon/config/v1",
		);
	});

	it("git cleanup --prune-neon-branches exits 1 with NON_INTERACTIVE and deletes nothing", async () => {
		const dir = makeTempDir("neon-half-tty-git-prune-");
		const repo = join(dir, "repo");
		mkdirSync(repo);
		git(repo, ["init", "-b", "main"]);
		writeFileSync(join(repo, "README.md"), "hi\n");
		git(repo, ["add", "."]);
		git(repo, ["commit", "-m", "init"]);

		const contextFile = join(repo, ".neon");
		applyContext(contextFile, {
			projectId: "proj-1",
			git: { map: { gone: "preview-gone" } },
		});

		const { apiHost, requests } = await startApiServer((req, send) => {
			if (
				req.method === "GET" &&
				req.path === "/projects/proj-1/branches"
			) {
				send(200, {
					branches: [
						{
							id: "br-main",
							project_id: "proj-1",
							name: "main",
							default: true,
							protected: false,
						},
						{
							id: "br-gone",
							project_id: "proj-1",
							name: "preview-gone",
							default: false,
							protected: false,
						},
					],
				});
				return;
			}
			send(404, { message: "not found" });
		});

		const result = await runInPty({
			mode: "stdin-pipe-stdout-tty",
			cwd: repo,
			args: [
				"git",
				"cleanup",
				"--prune-neon-branches",
				"--project-id",
				"proj-1",
				"--api-host",
				apiHost,
				"--api-key",
				"test-key",
				"--config-dir",
				join(dir, "config"),
				"--context-file",
				contextFile,
			],
		});

		expect(result.code).toBe(1);
		const message = extractErrorMessage(result.stderr);
		expect(message).toBe(
			"No interactive terminal. Refusing to delete 1 Neon branch(es) without confirmation; re-run interactively or pass --yes.",
		);
		expect(result.stderr).not.toContain("preview-gone");
		expect(matchErrorCode(message)).toBe("NON_INTERACTIVE");
		expect(requests.some((r) => r.method === "DELETE")).toBe(false);
		expect(readContextFile(contextFile).git?.map).toEqual({
			gone: "preview-gone",
		});
	});

	it("git sync does not hang on the pull confirmation prompt when stdin is piped", async () => {
		const dir = makeTempDir("neon-half-tty-git-sync-");
		const remote = join(dir, "remote.git");
		const repo = join(dir, "repo");
		mkdirSync(remote);
		git(remote, ["init", "--bare", "-b", "main"]);
		mkdirSync(repo);
		git(repo, ["init", "-b", "main"]);
		writeFileSync(join(repo, "README.md"), "hi\n");
		git(repo, ["add", "."]);
		git(repo, ["commit", "-m", "init"]);
		git(repo, ["remote", "add", "origin", remote]);
		git(repo, ["push", "-u", "origin", "main"]);

		const contextFile = join(repo, ".neon");
		applyContext(contextFile, { projectId: "proj-1", branch: "main" });

		const { apiHost } = await startApiServer((req, send) => {
			if (req.path === "/projects/proj-1/branches") {
				send(200, {
					branches: [
						{
							id: "br-main",
							project_id: "proj-1",
							name: "main",
							default: true,
							protected: false,
						},
					],
				});
				return;
			}
			if (req.path === "/projects/proj-1") {
				send(200, { project: { id: "proj-1", name: "proj-1" } });
				return;
			}
			send(404, { message: "not found" });
		});

		const result = await runInPty({
			mode: "stdin-pipe-stdout-tty",
			cwd: repo,
			args: [
				"git",
				"sync",
				"--no-env-pull",
				"--api-host",
				apiHost,
				"--api-key",
				"test-key",
				"--config-dir",
				join(dir, "config"),
				"--context-file",
				contextFile,
			],
		});

		expect(result.code).toBe(0);
		expect(result.ptyOutput).not.toContain("Pull latest for");
	}, 15_000);
});

describe("structured output on a full TTY suppresses prompts", {
	timeout: 15_000,
}, () => {
	it("claim delete -o json refuses on a full TTY without corrupting stdout", async () => {
		const dir = makeTempDir("neon-full-tty-claim-json-");
		const configDir = join(dir, "config");
		mkdirSync(configDir);
		const projectId = "quiet-fog-12345678";
		writeClaimableCredentials(configDir, {
			version: 1,
			origin: "https://claimable.neon.tech",
			registrationId: "reg_1",
			projectId,
			branchId: "br-main-12345678",
			identityAssertion: "assertion",
			expiresAt: "2099-01-01T00:00:00.000Z",
			assertionExpires: 4_000_000_000,
		});

		const result = await runInPty({
			mode: "full-tty",
			args: [
				"claim",
				"delete",
				projectId,
				"--output",
				"json",
				"--config-dir",
				configDir,
				"--context-file",
				join(dir, ".neon"),
			],
		});

		expect(result.code).toBe(1);
		expect(result.stdout.trim()).toBe("");
		const message = extractErrorMessage(result.stderr);
		expect(message).toBe(
			"No interactive terminal. Deleting a claimable project requires confirmation; re-run interactively or pass --yes.",
		);
		expect(matchErrorCode(message)).toBe("NON_INTERACTIVE");
	});

	it("projects list -o json skips the org picker on a full TTY when multiple orgs exist", async () => {
		const dir = makeTempDir("neon-full-tty-projects-json-");
		const { apiHost } = await startApiServer((req, send) => {
			if (req.path === "/users/me/organizations") {
				send(200, {
					organizations: [
						{ id: "org-alpha", name: "Secret Alpha" },
						{ id: "org-beta", name: "Secret Beta" },
					],
				});
				return;
			}
			if (req.path === "/projects/shared") {
				send(200, { projects: [] });
				return;
			}
			send(400, { message: "org_id is required" });
		});

		const result = await runInPty({
			mode: "full-tty",
			args: [
				"projects",
				"list",
				"--output",
				"json",
				"--api-host",
				apiHost,
				"--api-key",
				"test-key",
				"--config-dir",
				join(dir, "config"),
				"--context-file",
				join(dir, ".neon"),
			],
		});

		expect(result.code).toBe(1);
		expect(result.stdout.trim()).toBe("");
		const message = extractErrorMessage(result.stderr);
		expect(message).toBe(
			"No interactive terminal. Multiple organizations found; pass --org-id with one of: org-alpha, org-beta",
		);
		expect(result.stderr).not.toContain("Secret Alpha");
		expect(matchErrorCode(message)).toBe("NON_INTERACTIVE");
	});
});
