import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { apiRequest } from "@neon/e2e-harness";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
	createProject,
	deleteProject,
	runCli,
	runCliJson,
	spawnCli,
	uniqueProjectName,
	waitForProjectReady,
} from "./helpers.js";

type Branch = { id: string; name: string };

/** The tests of the app write through every connection string they can find. */
const APP_TEST = `import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { parseEnv } from "node:util";
import pg from "pg";
import { expect, test } from "vitest";
const { loadEnv } = await import(createRequire(import.meta.resolve("vitest")).resolve("vite"));
process.loadEnvFile("config/test.vars");
// dotenv-expand takes an empty variable for an unset one since version 12.
for (const [key, value] of Object.entries(parseEnv(readFileSync(".env.local", "utf8")))) process.env[key] ||= value;
const load = (mode, directory) => loadEnv(mode, directory, "");
const environments = [process.env, load("test", "."), load("production", "."), load("test", "packages/api")];
test("writes", async () => {
	const { NEON_BRANCH_ID, MARK, STOP, MY_OWN, NEON_API_KEY } = process.env;
	const urls = new Set(environments.flatMap((env) => Object.values(env)).filter((value) => value?.startsWith("postgres") && !value.includes("\${") && !value.includes("blocked-by-neon-verify")));
	expect(urls.size).toBeGreaterThan(0);
	const reached = new Set();
	for (const connectionString of urls) {
		const client = new pg.Client({ connectionString });
		await client.connect();
		await client.query("INSERT INTO marks VALUES ($1)", [MARK]);
		const { rows } = await client.query("SELECT current_setting('neon.branch_id') AS id");
		reached.add(rows[0].id);
		await client.end();
	}
	writeFileSync("wrote", MARK);
	if (STOP) await new Promise((done) => setTimeout(done, 60_000));
	expect([...reached]).toEqual([NEON_BRANCH_ID]);
	expect(MY_OWN).toBe("kept");
	expect(NEON_API_KEY).toBe("blocked-by-neon-verify");
	expect(MARK).not.toBe("fails");
}, 90_000);`;

describe.sequential("e2e — the branch neon verify writes to", () => {
	let projectId: string;
	let main: Branch;
	let dev: Branch;
	let mainUrl: string;
	let devUrl: string;
	let app: string;

	beforeAll(async () => {
		projectId = await createProject({
			name: uniqueProjectName("cli-verify-branch"),
		});
		[main] = await listBranches();
		mainUrl = await urlOf(main);
		await query(mainUrl, "CREATE TABLE marks (mark text)");
		await query(mainUrl, "INSERT INTO marks VALUES ('real')");
		await runCliJson([
			"branches",
			"create",
			"--name",
			"dev",
			"--parent",
			main.id,
			"--project-id",
			projectId,
		]);
		dev = (await listBranches()).find(({ name }) => name === "dev") ?? main;
		await waitForProjectReady(projectId);
		devUrl = await urlOf(dev);

		app = mkdtempSync(join(tmpdir(), "neon-verify-branch-"));
		symlinkSync(
			resolve(import.meta.dirname, "../node_modules"),
			join(app, "node_modules"),
		);
		write("package.json", '{ "type": "module" }');
		write(
			"tsconfig.json",
			'{ "compilerOptions": { "strict": true, "types": [] }, "include": ["index.ts"] }',
		);
		write("index.ts", "export const one: number = 1;");
		write("app.test.js", APP_TEST);
		const { hostname, username, password, pathname } = new URL(mainUrl);
		const [endpoint, ...domain] = hostname.split(".");
		// As pulled for main, with more ways to it that only a dotenv loader sees.
		write(
			".env.local",
			`DATABASE_URL="${mainUrl}"\nDATABASE_URL_UNPOOLED="${mainUrl}"\nNEON_BRANCH_ID=${main.id}\nREPORTS_URL="${mainUrl}"\nNEON_API_KEY=napi_in_the_file\nMY_OWN=kept\n`,
		);
		write(
			".env",
			`MAIN_ENDPOINT=${endpoint}\nSPLIT_URL="postgresql://${username}:${password}@\${MAIN_ENDPOINT}.${domain.join(".")}${pathname}?sslmode=require"\nCOLON_URL: ${mainUrl}\n`,
		);
		write(".env.production", `ELSEWHERE_URL="${mainUrl}"\n`);
		write("packages/api/.env", `NESTED_URL="${mainUrl}"\n`);
		write(
			"neon.ts",
			'import { defineConfig } from "@neon/config/v1";\nexport default defineConfig({ envFiles: ({ isDefault }) => [isDefault ? "config/test.vars" : "config/dev.vars"] });',
		);
		write("config/test.vars", `LISTED_URL="${mainUrl}"\n`);
	});

	afterAll(async () => {
		if (app) rmSync(app, { recursive: true, force: true });
		if (projectId) await deleteProject(projectId);
	});

	const write = (path: string, content: string) => {
		mkdirSync(dirname(join(app, path)), { recursive: true });
		writeFileSync(join(app, path), content);
	};

	const link = (branch: string) =>
		write(".neon", JSON.stringify({ projectId, branch }));

	const listBranches = () =>
		runCliJson<Branch[]>(["branches", "list", "--project-id", projectId]);

	const urlOf = async ({ id }: Branch) => {
		const { stdout } = await runCli(
			["connection-string", id, "--project-id", projectId],
			{ json: false },
		);
		return stdout.trim();
	};

	const query = async (connectionString: string, sql: string) => {
		const client = new pg.Client({ connectionString });
		await client.connect();
		try {
			return (await client.query(sql)).rows;
		} finally {
			await client.end();
		}
	};

	const marksOn = async (url: string) =>
		(await query(url, "SELECT mark FROM marks ORDER BY mark")).map(
			({ mark }) => mark,
		);

	const optionsWith = (env: Record<string, string>) => ({
		cwd: app,
		contextFile: join(app, ".neon"),
		env: { NEON_EXPERIMENTAL: "1", ...env },
		json: false,
	});

	/** Whether the tests of the last run have written. */
	const hasWritten = () => existsSync(join(app, "wrote"));

	const verify = (mark: string, ...args: string[]) => {
		rmSync(join(app, "wrote"), { force: true });
		return runCli(["verify", ...args], optionsWith({ MARK: mark }));
	};

	/** A run whose tests have written and then wait, until Ctrl-C. */
	const startAndWait = (mark: string) => {
		rmSync(join(app, "wrote"), { force: true });
		const child = spawnCli(
			["verify"],
			optionsWith({ MARK: mark, STOP: "1" }),
		);
		let stderr = "";
		child.stderr.on("data", (chunk) => {
			stderr += String(chunk);
		});
		const closed = new Promise((done) => child.on("close", done));
		return {
			written: vi.waitFor(() => expect(hasWritten()).toBe(true), 60_000),
			interrupt: async () => {
				child.kill("SIGINT");
				return { code: await closed, stderr };
			},
		};
	};

	const update = async ({ id }: Branch, branch: { protected: boolean }) => {
		await apiRequest(`/projects/${projectId}/branches/${id}`, {
			method: "PATCH",
			body: { branch },
		});
		await waitForProjectReady(projectId);
	};

	const makeDefault = async ({ id }: Branch) => {
		await runCliJson([
			"branches",
			"set-default",
			id,
			"--project-id",
			projectId,
		]);
		await waitForProjectReady(projectId);
	};

	const expectMain = async (marks: string[]) => {
		expect(await marksOn(mainUrl)).toEqual(marks);
		expect((await listBranches()).map(({ name }) => name).sort()).toEqual([
			"dev",
			"main",
		]);
	};

	it("runs on a temporary child of the linked default branch, whatever the outcome", async () => {
		link("main");
		const passed = await verify("passes");
		expect(passed.stderr).toMatch(
			/^Created branch verify-\w+ .* from main\./m,
		);
		expect(hasWritten()).toBe(true);
		expect(passed.stdout, passed.stderr).toBe(
			"type check  ok\ntests       ok\n",
		);
		expect(passed.stderr).toContain(
			"No drizzle.config.ts in this directory, so no migrations were checked.",
		);
		expect(passed.code).toBe(0);
		await expectMain(["real"]);

		const failed = await verify("fails");
		expect(hasWritten()).toBe(true);
		expect(failed.stdout).toContain("tests       FAIL");
		expect(failed.code).toBe(1);
		await expectMain(["real"]);

		const own = await verify("command", "--", "npx", "vitest", "run");
		expect(own.stdout, own.stderr).toBe("npx vitest run  ok\n");
		await expectMain(["real"]);

		// What the starter's deploy script calls.
		const named = await verify("named", "--temporary-branch");
		expect(named.stdout, named.stderr).toBe(
			"type check  ok\ntests       ok\n",
		);
		await expectMain(["real"]);
	});

	it("leaves main as it was after Ctrl-C", async () => {
		link("main");
		const run = startAndWait("interrupted");
		await run.written;
		const { code, stderr } = await run.interrupt();
		expect(stderr).toMatch(
			/Deleted branch verify-\w+\.\nERROR: Interrupted/,
		);
		expect(code).toBe(130);
		await expectMain(["real"]);
	});

	it("checks the migrations on the temporary branch only", async () => {
		link("main");
		write("drizzle.config.ts", 'export default { dialect: "postgresql" };');
		const unused = await verify("no-journal");
		expect(unused.stdout, unused.stderr).toBe(
			"type check  ok\ntests       ok\n",
		);
		expect(unused.stderr).toContain(
			"names a directory without migrations, so none were checked.",
		);
		write(
			"drizzle/meta/_journal.json",
			JSON.stringify({ entries: [{ tag: "0000_note", when: 1 }] }),
		);
		write(
			"drizzle/0000_note.sql",
			"ALTER TABLE marks ADD COLUMN note text",
		);
		try {
			const all = await verify("migrated");
			expect(all.stdout, all.stderr).toBe(
				"0000_note   ok\ntype check  ok\ntests       ok\n",
			);
			const only = await verify("only", "--migration");
			expect(only.stdout, only.stderr).toBe("0000_note  ok\n");
			expect(hasWritten()).toBe(false);
			expect(
				await query(
					mainUrl,
					"SELECT column_name FROM information_schema.columns WHERE table_name = 'marks'",
				),
			).toEqual([{ column_name: "mark" }]);
			await expectMain(["real"]);
		} finally {
			rmSync(join(app, "drizzle"), { recursive: true });
			rmSync(join(app, "drizzle.config.ts"));
		}
	});

	it("turns off the Auth webhook on the temporary branch only", async () => {
		link("main");
		const onMain = ["--project-id", projectId, "--branch", main.id];
		const webhook = ["neon-auth", "config", "webhook"];
		const policy = readFileSync(join(app, "neon.ts"), "utf8");
		await runCliJson(["neon-auth", "enable", ...onMain]);
		await runCliJson([
			...webhook,
			"update",
			"--enabled",
			"--url",
			"https://example.com/hook",
			"--enabled-events",
			"user.created",
			...onMain,
		]);
		write(
			"neon.ts",
			policy.replace("defineConfig({", "defineConfig({ auth: true,"),
		);
		try {
			const run = startAndWait("auth");
			await run.written;
			const child = (await listBranches()).find(({ name }) =>
				name.startsWith("verify-"),
			);
			expect(
				await runCliJson([
					...webhook,
					"get",
					"--project-id",
					projectId,
					"--branch",
					child?.id ?? "",
				]),
			).toMatchObject({ enabled: false });
			expect((await run.interrupt()).stderr).toContain(
				"Turned off the Neon Auth webhook on the temporary branch.",
			);
			expect(
				await runCliJson([...webhook, "get", ...onMain]),
			).toMatchObject({ enabled: true });
		} finally {
			write("neon.ts", policy);
		}
		await expectMain(["real"]);
	});

	it("refuses to run in place on the default branch, however it is named", async () => {
		for (const [linked, ...args] of [
			["main"],
			["dev", "--branch", "main"],
			["dev", "--branch", main.id],
		]) {
			link(linked);
			const refused = await verify("refused", "--in-place", ...args);
			expect(hasWritten()).toBe(false);
			expect(refused.stderr).toContain(
				`main (${main.id}) is the project's default branch.`,
			);
			expect(refused.stderr).toMatch(
				/neon verify --branch main\n[\s\S]*neon verify --in-place --branch main --force\n/,
			);
			expect(refused.stdout).toBe("");
			expect(refused.code).toBe(1);
			await expectMain(["real"]);
		}
		// Copied from a directory that isn't linked, the command still names the project.
		link("main");
		const elsewhere = await runCli(["verify", "--in-place"], {
			...optionsWith({}),
			cwd: tmpdir(),
		});
		expect(elsewhere.stderr).toContain(
			`neon verify --in-place --project-id ${projectId} --branch main --force\n`,
		);
	});

	it("runs in place on another branch, and on main only with --force", async () => {
		link("dev");
		const onDev = await verify("on-dev", "--in-place");
		expect(onDev.stdout, onDev.stderr).toBe(
			"type check  ok\ntests       ok\n",
		);
		expect(onDev.stderr).not.toContain("Created branch");
		expect(await marksOn(devUrl)).toContain("on-dev");
		await expectMain(["real"]);

		link("main");
		const forced = await verify("forced", "--in-place", "--force");
		expect(forced.stdout, forced.stderr).toBe(
			"type check  ok\ntests       ok\n",
		);
		const marks = await marksOn(mainUrl);
		expect(marks).toContain("forced");
		await query(mainUrl, "DELETE FROM marks WHERE mark = 'forced'");
		await expectMain(["real"]);
	});

	it("never runs in place on a protected branch", async () => {
		for (const branch of [dev, main]) {
			link(branch.name);
			await update(branch, { protected: true });
			try {
				const refused = await verify(
					"refused",
					"--in-place",
					"--force",
				);
				expect(refused.stderr).toContain(
					`${branch.name} (${branch.id}) is protected.`,
				);
				expect(hasWritten()).toBe(false);
				expect(refused.code).toBe(1);
			} finally {
				await update(branch, { protected: false });
			}
		}
		await expectMain(["real"]);
	});

	it("goes by which branch is the default now, not by its name", async () => {
		await makeDefault(dev);
		try {
			link("dev");
			const refused = await verify("refused", "--in-place");
			expect(refused.stderr).toContain(
				`dev (${dev.id}) is the project's default branch.`,
			);
			expect(refused.code).toBe(1);
			expect(await marksOn(devUrl)).not.toContain("refused");
		} finally {
			await makeDefault(main);
		}
	});
});
