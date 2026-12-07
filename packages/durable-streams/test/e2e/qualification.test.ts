import { spawn } from "node:child_process";
import { access, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { configuredOrgId, loadEnv, requireApiKey } from "@neon/e2e-harness/env";
import {
	createProject,
	deleteProject,
	uniqueProjectName,
} from "@neon/e2e-harness/projects";
import { expect, test } from "vitest";

const root = resolve(import.meta.dirname, "../..");
loadEnv(root);

async function command(
	args: string[],
	env: NodeJS.ProcessEnv,
	signal?: AbortSignal,
) {
	signal?.throwIfAborted();
	const child = spawn(args[0]!, args.slice(1), {
		cwd: root,
		env,
		stdio: "inherit",
		detached: true,
	});
	const stop = (value: NodeJS.Signals) => {
		if (!child.pid) return;
		try {
			process.kill(-child.pid, value);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
		}
	};
	let force: ReturnType<typeof setTimeout> | undefined;
	const abort = () => {
		stop("SIGTERM");
		force = setTimeout(() => stop("SIGKILL"), 5000).unref();
	};
	signal?.addEventListener("abort", abort, { once: true });
	try {
		const status = await new Promise<number | null>((done, fail) => {
			child.once("error", fail);
			child.once("close", done);
		});
		signal?.throwIfAborted();
		if (status !== 0)
			throw new Error(
				`${args[0]} ${args.slice(1).join(" ")} exited ${status}`,
			);
	} finally {
		signal?.removeEventListener("abort", abort);
		clearTimeout(force);
	}
}
async function environment(path: string): Promise<Record<string, string>> {
	return Object.fromEntries(
		(await readFile(resolve(root, path), "utf8"))
			.trim()
			.split("\n")
			.map((line) => {
				const index = line.indexOf("=");
				if (index < 1)
					throw new Error(
						"Invalid generated qualification environment",
					);
				return [line.slice(0, index), line.slice(index + 1)];
			}),
	);
}
async function exists(path: string) {
	try {
		await access(resolve(root, path));
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

test("qualifies the workspace package against actual Neon services", async () => {
	requireApiKey();
	if (!process.env.NEON_PROJECT_ID && !configuredOrgId())
		throw new Error(
			"Set NEON_ORG_ID to a dedicated throwaway organization, or NEON_PROJECT_ID to an existing dedicated test project",
		);
	const ledger = ".neon-test-state-qualification.json";
	for (const path of [
		ledger,
		".neon-test-state.json",
		".neon-test-state-hints.json",
		".neon-test-state-multi-instance.json",
		".neon-test-state-multi-instance-artifacts.json",
		".neon-test-state-recovery.json",
		".neon-test-state-inplace.json",
		".env.neon.test",
		".env.neon.function",
		".env.neon.hints",
		".env.neon.hints.function",
	]) {
		if (await exists(path))
			throw new Error(
				`Clean up the recorded earlier run before qualification: ${path}`,
			);
	}
	// Child tools always write their scoped files. GITHUB_ENV is for later Actions
	// steps and cannot communicate back to this coordinator's process.env.
	const env = { ...process.env };
	delete env.GITHUB_ENV;
	let projectId = env.NEON_PROJECT_ID;
	const name = uniqueProjectName("durable-streams");
	await writeFile(
		resolve(root, ledger),
		JSON.stringify({
			name,
			existingProjectId: projectId,
			ownedProject: !projectId,
		}),
		{ flag: "wx", mode: 0o600 },
	);
	// Unlike Vitest's assertion timeout, this terminates the whole child process
	// group, leaving time for finally and the independent Actions cleanup step.
	const deadline = AbortSignal.timeout(40 * 60_000);
	const run = (args: string[], scoped: NodeJS.ProcessEnv) =>
		command(args, scoped, deadline);
	let primary: NodeJS.ProcessEnv | undefined;
	let hints: NodeJS.ProcessEnv | undefined;
	let clean = true;
	const cleanupErrors: unknown[] = [];
	const cleanup = async (args: string[], scoped: NodeJS.ProcessEnv) => {
		try {
			await command(args, scoped);
		} catch (error) {
			clean = false;
			cleanupErrors.push(error);
		}
	};
	try {
		await run(
			[
				"pnpm",
				"--filter",
				"@neon/realtime",
				"--filter",
				"@neon/functions",
				"--filter",
				"@neon/sdk",
				"build",
			],
			env,
		);
		await run(["pnpm", "build"], env);
		if (!projectId)
			projectId = await createProject({ name, pgVersion: 18 });
		env.NEON_PROJECT_ID = projectId;
		await writeFile(
			resolve(root, ledger),
			JSON.stringify({
				name,
				projectId,
				ownedProject: !process.env.NEON_PROJECT_ID,
			}),
			{ mode: 0o600 },
		);
		primary = {
			...env,
			NEON_TEST_BRANCH_LABEL: "primary",
			NEON_TEST_STATE_FILE: ".neon-test-state.json",
			NEON_TEST_ENV_FILE: ".env.neon.test",
			NEON_TEST_FUNCTION_ENV_FILE: ".env.neon.function",
			NEON_TEST_MAINTENANCE_HINTS: "off",
			NEON_TEST_NO_CRON: "0",
			NEON_TEST_LIVE_FALLBACK_MS: "60000",
			NEON_TEST_LIVE_VALIDATION_MS: "60000",
		};
		await run(
			[process.execPath, "scripts/neon-test-environment.mjs", "create"],
			primary,
		);
		Object.assign(primary, await environment(".env.neon.test"));
		await run(
			[process.execPath, "scripts/neon-test-function.mjs"],
			primary,
		);
		Object.assign(primary, await environment(".env.neon.function"));
		const vitest = (project: string, ...args: string[]) => [
			"pnpm",
			"exec",
			"vitest",
			"run",
			"--config",
			"vitest.neon.config.ts",
			"--project",
			project,
			...args,
		];
		await run(vitest("function"), primary);
		for (const profile of ["neon", "integration", "conformance"]) {
			await run([process.execPath, "scripts/neon-test-conformance.mjs"], {
				...primary,
				NEON_QUALIFICATION_PROFILE: profile,
			});
		}
		await run(vitest("neon", "test/neon/multi-instance.test.ts"), primary);
		await run(vitest("recovery"), primary);
		hints = {
			...env,
			NEON_TEST_BRANCH_LABEL: "hints",
			NEON_TEST_STATE_FILE: ".neon-test-state-hints.json",
			NEON_TEST_ENV_FILE: ".env.neon.hints",
			NEON_TEST_FUNCTION_ENV_FILE: ".env.neon.hints.function",
			NEON_TEST_MAINTENANCE_HINTS: "on",
			NEON_TEST_LIVE_FALLBACK_MS: "60000",
			NEON_TEST_LIVE_VALIDATION_MS: "60000",
			NEON_TEST_NO_CRON: "1",
		};
		await run(
			[process.execPath, "scripts/neon-test-environment.mjs", "create"],
			hints,
		);
		Object.assign(hints, await environment(".env.neon.hints"));
		await run([process.execPath, "scripts/neon-test-function.mjs"], hints);
		Object.assign(hints, await environment(".env.neon.hints.function"));
		await run(vitest("hints"), hints);
	} catch (error) {
		cleanupErrors.push(error);
	} finally {
		if (primary) {
			// These tools validate exact ledger/branch identities before cleanup.
			for (const [file, script] of [
				[
					".neon-test-state-multi-instance.json",
					"neon-test-multi-instance-cleanup.mjs",
				],
				[
					".neon-test-state-inplace.json",
					"neon-test-inplace-cleanup.mjs",
				],
			]) {
				if (file && script && (await exists(file)))
					await cleanup(
						[process.execPath, `scripts/${script}`],
						primary,
					);
			}
		}
		if (hints)
			await cleanup(
				[
					process.execPath,
					"scripts/neon-test-environment.mjs",
					"delete",
				],
				hints,
			);
		if (primary)
			await cleanup(
				[
					process.execPath,
					"scripts/neon-test-environment.mjs",
					"delete",
				],
				primary,
			);
		if (projectId && !process.env.NEON_PROJECT_ID) {
			try {
				await deleteProject(projectId);
			} catch (error) {
				clean = false;
				cleanupErrors.push(error);
			}
		}
		// A failed create may have allocated a project without returning its ID.
		// Keep its recorded name for the independent cleanup step in that case.
		if (clean && projectId) await rm(resolve(root, ledger));
	}
	if (cleanupErrors.length)
		throw new AggregateError(
			cleanupErrors,
			"Qualification failed (cleanup failures retain the ownership ledger)",
		);
	expect(clean).toBe(true);
}, 3_000_000);
