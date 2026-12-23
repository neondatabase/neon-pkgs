import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requireApiKey } from "@neon/e2e-harness";
import { expect } from "vitest";
import {
	createProject,
	e2eTest,
	runCli,
	uniqueProjectName,
} from "./helpers.js";

e2eTest(
	"plans, deploys and overrides Auth settings without printing credentials",
	async ({ track }) => {
		const projectId = await createProject({
			name: uniqueProjectName("cli-auth-settings"),
		});
		track(projectId);
		const cwd = mkdtempSync(join(tmpdir(), "neon-auth-policy-"));
		const path = join(cwd, "neon.ts");
		const env = {
			GITHUB_CLIENT_SECRET: crypto.randomUUID(),
			SMTP_HOST: `smtp-${crypto.randomUUID()}.example.org`,
			SMTP_PASSWORD: crypto.randomUUID(),
			SMTP_USERNAME: crypto.randomUUID(),
		};
		function policy(allowLocalhost: boolean) {
			writeFileSync(
				path,
				`export default { auth: {
			allowLocalhost: ${allowLocalhost},
			socialProviders: { github: { clientId: "example-app", clientSecret: process.env.GITHUB_CLIENT_SECRET } },
			emailProvider: { host: process.env.SMTP_HOST, port: 587, username: process.env.SMTP_USERNAME,
				password: process.env.SMTP_PASSWORD, senderEmail: "auth@example.org", senderName: "Example" },
		} };`,
			);
		}
		async function run(args: string[], code = 0, json = false) {
			const result = await runCli(
				[...args, "--project-id", projectId, "--config", path],
				{
					cwd,
					json,
					apiKey: null,
					env: {
						...env,
						NEON_API_KEY: requireApiKey(),
						DEBUG: json ? "1" : undefined,
					},
				},
			);
			const output = result.stdout + result.stderr;
			for (const value of [...Object.values(env), requireApiKey()])
				expect(output.includes(value)).toBe(false);
			expect(result.code, output).toBe(code);
			if (json) {
				JSON.parse(result.stdout);
				if (code !== 0)
					expect(result.stderr).toContain("DEBUG: Stack:");
			}
			return output;
		}
		const deploy = ["deploy", "--no-env-pull"];
		try {
			policy(false);
			expect(await run(["config", "plan"])).toContain(
				"auth.socialProviders.github.clientSecret",
			);
			expect(await run(["config", "plan"], 0, true)).toContain(
				"(secret)",
			);
			expect(await run(deploy)).toContain("auth.emailProvider.password");
			expect(await run(deploy)).toContain("No changes");
			expect(await run([...deploy, "--yes"])).toContain("No changes");
			policy(true);
			expect(await run(deploy, 1)).toContain("auth.allowLocalhost");
			expect(await run(deploy, 1, true)).toContain("auth.allowLocalhost");
			expect(
				await run([...deploy, "--update-existing"], 0, true),
			).toContain("auth.socialProviders.github.clientSecret");
			expect(await run(deploy)).toContain("No changes");
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	},
);
