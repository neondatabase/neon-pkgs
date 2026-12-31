import { execFileSync, spawn } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawn as spawnPty } from "node-pty";
import stripAnsi from "strip-ansi";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
} from "vitest";
import { inColumns } from "../functions/templates_help";
import { FIXTURE_REGISTRY_DIR } from "../test_utils/registry";

const CLI = join(process.cwd(), "dist/cli.js");
const FLAG = { NEON_EXPERIMENTAL: "1" };
const UNREACHABLE = {
	NEON_FUNCTION_REGISTRY_DIR: "",
	NEON_FUNCTION_REGISTRY_URL: "http://127.0.0.1:9/registry.json",
};

const root = mkdtempSync(join(tmpdir(), "neon-functions-add-"));
let npmRegistry: Server;
let npmUrl: string;
let project: string;
let projects = 0;

const PACKAGES = [
	{ name: "tiny-photos", version: "1.2.3" },
	{ name: "@neon/vite", version: "0.1.0" },
];

/** An npm registry with these packages, which have nothing but a manifest. */
beforeAll(async () => {
	const answers = new Map<string, () => string | Buffer>();
	for (const [index, manifest] of PACKAGES.entries()) {
		const { name, version } = manifest;
		const source = join(root, `package-${index}`);
		mkdirSync(source);
		writeFileSync(join(source, "package.json"), JSON.stringify(manifest));
		const file = execFileSync("npm", ["pack", "--silent"], {
			cwd: source,
			encoding: "utf8",
		}).trim();
		const tarball = readFileSync(join(source, file));
		answers.set(`/${file}`, () => tarball);
		answers.set(`/${name.replace("/", "%2f")}`, () =>
			JSON.stringify({
				name,
				"dist-tags": { latest: version },
				versions: {
					[version]: {
						...manifest,
						dist: { tarball: `${npmUrl}/${file}` },
					},
				},
			}),
		);
	}
	npmRegistry = createServer((request, response) => {
		const answer = answers.get(request.url ?? "");
		response.statusCode = answer ? 200 : 404;
		response.end(answer?.() ?? "{}");
	});
	await new Promise<void>((resolve) =>
		npmRegistry.listen(0, "127.0.0.1", resolve),
	);
	const address = npmRegistry.address();
	if (address === null || typeof address === "string") {
		throw new Error("The npm registry has no port.");
	}
	npmUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(() => {
	npmRegistry.closeAllConnections();
	npmRegistry.close();
	rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
	project = join(root, `project-${projects++}`);
	mkdirSync(project);
	write("package.json", '{ "name": "plain" }\n');
});

const read = (path: string) => readFileSync(join(project, path), "utf8");
const write = (path: string, contents: string) => {
	mkdirSync(dirname(join(project, path)), { recursive: true });
	writeFileSync(join(project, path), contents);
};

const NEON_TS = `import { defineConfig } from "@neon/config/v1";

export default defineConfig({
  auth: true,
  functions: {
    api: {
      name: "API",
      source: "functions/api.ts",
      env: {
        APP_ORIGIN: { value: process.env.APP_ORIGIN, required: true },
      },
    },
  },
});
`;

const viteProject = (neonTs = NEON_TS) => {
	write(
		"package.json",
		`${JSON.stringify(
			{
				name: "app",
				scripts: { dev: "vite", deploy: "node deploy.js" },
				devDependencies: { "@neon/vite": "0.1.0" },
			},
			null,
			2,
		)}\n`,
	);
	write("neon.ts", neonTs);
	write("server/auth.ts", "export const tokenAuth = (run) => run;\n");
	write("server/db/index.ts", "export const db = {};\n");
};

/** Every file of the project with its contents, without `node_modules`. */
const contents = (directory = project): Record<string, string> =>
	Object.fromEntries(
		readdirSync(directory, { recursive: true, withFileTypes: true })
			.filter((entry) => !entry.parentPath.includes("node_modules"))
			.map((entry) => {
				const path = join(entry.parentPath, entry.name);
				return [
					path.slice(directory.length + 1),
					entry.isFile() ? readFileSync(path, "utf8") : "",
				];
			}),
	);

const environment = (): Record<string, string> => ({
	PATH: process.env.PATH ?? "",
	HOME: root,
	USERPROFILE: root,
	XDG_CONFIG_HOME: join(root, ".config"),
	NO_COLOR: "1",
	NO_UPDATE_NOTIFIER: "1",
	NEON_FUNCTION_REGISTRY_DIR: FIXTURE_REGISTRY_DIR,
	npm_config_registry: npmUrl,
	npm_config_cache: join(root, "npm-cache"),
	npm_config_audit: "false",
});

const neon = (
	args: string[],
	extra: Record<string, string> = {},
	cwd = project,
) =>
	new Promise<{ code: number | null; stdout: string; stderr: string }>(
		(resolve, reject) => {
			const child = spawn(
				process.execPath,
				[CLI, ...args, "--no-analytics"],
				{
					cwd,
					stdio: ["ignore", "pipe", "pipe"],
					env: { ...environment(), CI: "true", ...extra },
				},
			);
			let stdout = "";
			let stderr = "";
			child.stdout.on("data", (chunk) => (stdout += chunk));
			child.stderr.on("data", (chunk) => (stderr += chunk));
			child.on("error", reject);
			child.on("close", (code) => resolve({ code, stdout, stderr }));
		},
	);

const add = (args: string[], extra?: Record<string, string>) =>
	neon(["functions", "add", ...args], extra);

const restart = () => {
	rmSync(project, { recursive: true });
	mkdirSync(project);
	write("package.json", '{ "name": "plain" }\n');
};

describe("neon functions add and new", { timeout: 60_000 }, () => {
	test.each([
		["an empty handler", ["ideas", "--no-install", "-o", "json"], 0],
		["a template", ["ideas", "--template", "notes", "--no-install"], 0],
		["your own file", ["ideas", "--source", "a.ts", "--no-install"], 0],
		["no name", [], 1],
	])("do the same for %s", async (_, args, code) => {
		const results = [];
		for (const name of ["add", "new"]) {
			restart();
			const result = await neon(["functions", name, ...args]);
			results.push({ ...result, files: contents() });
		}
		expect(results[0]).toEqual(results[1]);
		expect(results[0]?.code).toBe(code);
	});

	test("the argument is a name, also when a template has that ID", async () => {
		const { code, stdout, stderr } = await add(
			["notes", "--no-install", "-o", "json"],
			UNREACHABLE,
		);
		expect(code).toBe(0);
		expect(stderr).toBe(
			"Created functions/notes.ts.\nCreated neon.ts: added functions.notes.\nInstall the Neon config packages to use neon.ts: npm install @neon/config @neon/env\nNext: `neon dev` to run it locally, `neon config apply` to deploy.\nnotes has no template. If you wanted one, remove notes from neon.ts, then run: neon functions add notes --template <id>\n",
		);
		expect(JSON.parse(stdout)).toMatchObject({
			template: null,
			functions: [{ slug: "notes", source: "functions/notes.ts" }],
			config: { path: "neon.ts", action: "created" },
		});
		expect(read("neon.ts")).toContain('source: "./functions/notes.ts"');
		const other = await add(["b", "--config", "neon.ts"], UNREACHABLE);
		expect(other.stderr).toContain(
			"neon functions add b --template <id> --config neon.ts\n",
		);
		const again = await add(["notes"], UNREACHABLE);
		expect(again.code).toBe(1);
		expect(again.stderr).not.toContain("remove notes");
	});

	test("--template installs under the name, or under its own ID", async () => {
		const named = ["ideas", "--template", "hello", "--name", "My ideas"];
		expect((await add([...named, "--no-install"])).code).toBe(0);
		expect(read("neon.ts")).toContain('name: "My ideas"');
		expect(read("functions/ideas/index.ts")).toBeTruthy();
		await add(["--template", "hello", "--no-install"]);
		expect(read("functions/hello/index.ts")).toBeTruthy();
	});

	test.each([
		[["hello", "--slug", "ideas"], "Unknown argument: slug"],
		[["hello", "--all-operations"], "need a template"],
		[["hello", "--no-add-to-config"], "need a template"],
		[["--yes"], "Pass the function's name"],
		[
			["a", "--source", "a.ts", "--template", "hello"],
			"mutually exclusive",
		],
		[["a", "--source", "a.ts", "--dir", "b"], "mutually exclusive"],
		[["a", "--config", "other.ts"], "passed as --config does not exist"],
		[["a", "--template", "helo"], "Did you mean hello?"],
		[
			["--template", "mailer", "--name", "Mail"],
			"--name is for one function",
		],
		[
			["send-mail"],
			"If this is a template, run: neon functions add sendmail --template send-mail (without",
		],
	])("%j creates nothing", async (args, message) => {
		const before = contents();
		const { code, stderr } = await add(args);
		expect(code).toBe(1);
		expect(stderr).toContain(message);
		expect(contents()).toEqual(before);
	});

	test("installs without a question, and exits with 1 when that fails", async () => {
		for (const args of [["ideas"], ["ideas", "--template", "mailer"]]) {
			restart();
			const skipped = await add([...args, "--no-install", "-o", "json"]);
			expect(skipped.code).toBe(0);
			expect(JSON.parse(skipped.stdout).next_steps[0]).toContain(
				"npm install",
			);
			restart();
			// The registry of this test has none of these packages.
			const failed = await add([...args, "-o", "json"]);
			expect(failed.code).toBe(1);
			expect(JSON.parse(failed.stdout)).toMatchObject({
				installed: false,
				config: { action: "created" },
			});
		}
	});
});

describe("neon functions add in a terminal", { timeout: 60_000 }, () => {
	const DOWN = "\u001b[B";
	const ENTER = "\r";

	/** Answers each question once its text is on the screen, and returns the whole screen. */
	const ask = (args: string[], answers: [question: string, keys: string][]) =>
		new Promise<{ code: number; screen: string }>((resolve) => {
			const pending = [...answers];
			let screen = "";
			const terminal = spawnPty(
				process.execPath,
				[CLI, "functions", "add", ...args, "--no-analytics"],
				{ cwd: project, cols: 120, rows: 40, env: environment() },
			);
			terminal.onData((data) => {
				screen += stripAnsi(data);
				const next = pending[0];
				if (next && screen.includes(next[0])) {
					pending.shift();
					terminal.write(next[1]);
				}
			});
			terminal.onExit(({ exitCode }) => {
				expect(pending).toEqual([]);
				resolve({ code: exitCode, screen });
			});
		});

	beforeAll(() => {
		const helper = join(
			process.cwd(),
			"node_modules/node-pty/prebuilds",
			`${process.platform}-${process.arch}`,
			"spawn-helper",
		);
		if (existsSync(helper)) chmodSync(helper, 0o755);
	});

	test("asks for an empty handler or a template", async () => {
		const empty = await ask(
			["ideas"],
			[
				["start from?", ENTER],
				["Install @neon/config", "n"],
			],
		);
		expect(empty.code).toBe(0);
		expect(empty.screen).not.toContain("has no template");
		expect(read("functions/ideas.ts")).toContain("export default");

		const template = await ask(
			["greet"],
			[
				["start from?", `${DOWN}${ENTER}`],
				["Which template", ENTER],
			],
		);
		expect(template.code).toBe(0);
		expect(read("functions/greet/index.ts")).toBeTruthy();
	});

	test("asks for a missing name, and suggests the one of the template", async () => {
		const { code } = await ask(
			["--no-install"],
			[
				["start from?", `${DOWN}${ENTER}`],
				["Which template", ENTER],
				["Name of the function", ENTER],
			],
		);
		expect(code).toBe(0);
		expect(read("functions/hello/index.ts")).toBeTruthy();
		await ask(
			["--source", "src/api.ts", "--no-install"],
			[["Name of the function", `api${ENTER}`]],
		);
		expect(read("neon.ts")).toContain('source: "./src/api.ts"');
	});

	test("asks nothing with --yes or -o json, and writes nothing after Ctrl+C", async () => {
		for (const args of [
			["a", "--yes"],
			["b", "-o", "json"],
		]) {
			const { code, screen } = await ask([...args, "--no-install"], []);
			expect(code).toBe(0);
			expect(screen).not.toContain("start from?");
		}
		const forced = await ask(["d", "--force"], []);
		expect(forced.screen).toContain("need a template");
		const before = contents();
		const { screen } = await ask(["c"], [["start from?", "\u0003"]]);
		expect(screen).toContain("Cancelled; nothing was written.");
		expect(contents()).toEqual(before);
	});
});

describe("the templates in --help", { timeout: 60_000 }, () => {
	const help = async (home: string, extra?: Record<string, string>) => {
		const { code, stdout } = await add(["--help", "--config-dir", home], {
			...extra,
		});
		expect(code).toBe(0);
		return stdout.slice(stdout.indexOf("Templates for --template:"));
	};

	test("come from the registry, then from the cache", async () => {
		const home = join(root, "help");
		mkdirSync(home);
		const registry = createServer((request, response) => {
			const path = join(FIXTURE_REGISTRY_DIR, request.url ?? "");
			response.end(existsSync(path) ? readFileSync(path) : "");
		});
		await new Promise<void>((resolve) =>
			registry.listen(0, "127.0.0.1", resolve),
		);
		const address = registry.address();
		if (address === null || typeof address === "string") {
			throw new Error("The registry has no port.");
		}
		const source = {
			NEON_FUNCTION_REGISTRY_DIR: "",
			NEON_FUNCTION_REGISTRY_URL: `http://127.0.0.1:${address.port}/registry.json`,
		};
		const first = await help(home, source);
		expect(first).toMatch(
			/^Templates for --template:\n {2}digest +hello +/,
		);
		registry.closeAllConnections();
		registry.close();
		expect(await help(home, source)).toBe(first);
		// An old list is better than none.
		const cache = join(home, "function-templates.json");
		const list = JSON.parse(readFileSync(cache, "utf8"));
		writeFileSync(cache, JSON.stringify({ ...list, fetchedAt: 0 }));
		expect(await help(home, source)).toBe(first);
		writeFileSync(cache, JSON.stringify({ ...list, ids: ["\u001b[2J"] }));
		expect(await help(home, source)).not.toContain("\u001b");
		writeFileSync(cache, JSON.stringify(list));
		// Another registry has other templates.
		expect(await help(home, UNREACHABLE)).not.toContain("hello");
	});

	test("are a link when the registry doesn't answer in time", async () => {
		const silent = createServer(() => {});
		await new Promise<void>((resolve) =>
			silent.listen(0, "127.0.0.1", resolve),
		);
		const address = silent.address();
		if (address === null || typeof address === "string") {
			throw new Error("The registry has no port.");
		}
		const started = Date.now();
		expect(
			await help(join(root, "silent"), {
				NEON_FUNCTION_REGISTRY_DIR: "",
				NEON_FUNCTION_REGISTRY_URL: `http://127.0.0.1:${address.port}/registry.json`,
			}),
		).toBe(
			"Templates for --template: `neon functions templates list` describes them, as does https://neon.com/functions/templates\n",
		);
		expect(Date.now() - started).toBeLessThan(5_000);
		silent.closeAllConnections();
		silent.close();
	});

	test("are the same for `functions new`", async () => {
		const args = ["functions", "new", "--help"];
		expect(await neon(args, UNREACHABLE)).toEqual(
			await add(["--help"], UNREACHABLE),
		);
	});

	test("fill the columns from top to bottom", () => {
		expect(inColumns(["a", "bb", "c", "d", "e"], 12)).toBe(
			"  a   d\n  bb  e\n  c",
		);
		expect(inColumns(["long-name", "b"], 5)).toBe("  long-name\n  b");
	});
});

describe("in a project with @neon/vite", { timeout: 60_000 }, () => {
	test("names the project's scripts after an empty handler", async () => {
		viteProject();
		const { stderr } = await add(["notes", "--yes", "--no-install"]);
		expect(stderr).toContain(
			"Next: `npm run dev` to run it locally, `npm run deploy` to deploy.\n",
		);
	});

	test("without NEON_EXPERIMENTAL it gets the plain templates", async () => {
		viteProject();
		const unknown = await add(["--template", "photo-upload"]);
		expect(unknown.stderr).toContain("Unknown function template");
		const { stdout, stderr } = await add([
			"--template",
			"hello",
			"--no-install",
		]);
		// Its own scripts, because `neon dev` and `neon config apply` can fail there.
		expect(stdout).toContain("  npm run dev\n  npm run deploy\n");
		expect(`${stdout}${stderr}${unknown.stderr}`).not.toContain("vite");
		expect(read("functions/hello/index.ts")).toBe(
			readFileSync(
				join(FIXTURE_REGISTRY_DIR, "hello/functions/index.ts"),
				"utf8",
			),
		);
		const help = await add(["--help"], UNREACHABLE);
		expect(await add(["--help"], { ...FLAG, ...UNREACHABLE })).toEqual(
			help,
		);
		expect(help.stdout).not.toContain("vite");
	});

	test("installs the version for it, and asks only for variables it lacks", async () => {
		viteProject();
		const { stdout } = await add(
			["greet", "--template", "hello", "--no-install"],
			FLAG,
		);
		expect(read("functions/greet/index.ts")).toContain(
			'from "@/server/auth"',
		);
		expect(read("neon.ts")).toContain(
			"env: { APP_ORIGIN: { value: process.env.APP_ORIGIN, required: true }, GREETING: { value: process.env.GREETING, required: true } }",
		);
		expect(read(".env.example")).toBe("# What to say.\nGREETING=\n");
		expect(stdout).toContain("npm run deploy");
		expect(stdout).not.toMatch(/APP_ORIGIN|config apply/);
	});

	test("keeps the version of a package that the project has", async () => {
		viteProject();
		const manifest = JSON.parse(read("package.json"));
		manifest.dependencies = {
			"mailer-sdk": "9.0.0",
			"tiny-photos": "9.0.0",
		};
		write("package.json", JSON.stringify(manifest));
		const before = read("package.json");
		for (const template of ["mailer", "photo-upload"]) {
			const { code, stdout } = await add(
				["--template", template, "-y"],
				FLAG,
			);
			expect(code).toBe(0);
			expect(stdout).not.toContain("Dependencies");
		}
		expect(read("package.json")).toBe(before);
	});

	test("installs the plain template when there is no other, and says so", async () => {
		viteProject();
		const { code, stderr } = await add(
			["--template", "notes", "--no-install"],
			FLAG,
		);
		expect(code).toBe(0);
		expect(stderr).toContain(
			"notes has no version for @neon/vite, so this is the plain template. It doesn't use the sign-in of the app.\n",
		);
	});

	test("lists its templates before the plain ones", async () => {
		const ids = async (extra?: Record<string, string>) => {
			const list = ["functions", "templates", "list", "-o", "json"];
			const { stdout } = await neon(list, extra);
			return JSON.parse(stdout).map(({ id }: { id: string }) => id);
		};
		const plain = await ids(FLAG);
		viteProject();
		expect(await ids()).toEqual(plain);
		expect(await ids(FLAG)).toEqual([
			"hello",
			"photo-upload",
			...plain.filter((id: string) => id !== "hello"),
		]);
	});

	test("refuses a template whose imports the project doesn't have", async () => {
		viteProject();
		rmSync(join(project, "server"), { recursive: true });
		const before = contents();
		const one = await add(["--template", "hello"], FLAG);
		expect(one.stderr).toContain(
			"ERROR: hello imports server/auth, which this project doesn't have. Nothing was changed.\n",
		);
		const feature = await add(["--template", "photo-upload"], FLAG);
		expect(feature.stderr).toContain(
			"imports server/auth and server/db, which",
		);
		expect(contents()).toEqual(before);
	});
});

describe("a template with files for several places", {
	timeout: 60_000,
}, () => {
	const addPhotos = (args: string[] = ["-y"]) =>
		add(["--template", "photo-upload", ...args], FLAG);

	test("copies files, installs packages, declares the bucket and prints the edits", async () => {
		viteProject();
		const { code, stdout } = await addPhotos();
		expect(code).toBe(0);
		for (const path of ["server/photos.ts", "web/photos.ts"]) {
			expect(read(path)).toBe(
				readFileSync(
					join(FIXTURE_REGISTRY_DIR, "vite/photo-upload", path),
					"utf8",
				),
			);
		}
		expect(read("neon.ts")).toBe(
			NEON_TS.replace(
				/\}\);\n$/,
				"  buckets: {\n    photos: {},\n  },\n});\n",
			),
		);
		expect(JSON.parse(read("package.json"))).toMatchObject({
			dependencies: { "tiny-photos": "1.2.3" },
		});
		expect(existsSync(join(project, "node_modules/tiny-photos"))).toBe(
			true,
		);
		expect(stdout.slice(stdout.indexOf("Next:")).trim()).toBe(`Next:
  1. server/index.ts: export * from "./photos";
  2. npm run db:generate -- --name photos
  3. npm run setup`);
	});

	test("prints only JSON on stdout, also while it installs", async () => {
		viteProject();
		const { stdout, stderr } = await addPhotos(["-y", "-o", "json"]);
		expect(JSON.parse(stdout)).toMatchObject({
			template: "photo-upload",
			config: { path: "neon.ts", action: "updated" },
			dependencies: ["tiny-photos@1.2.3"],
			installed: true,
		});
		expect(stderr).toContain("packages in");
	});

	test("starts the edits in the folder of neon.ts", async () => {
		viteProject();
		write(".neon", "{}\n");
		mkdirSync(join(project, "web"));
		const { stdout } = await neon(
			["functions", "add", "--template", "photo-upload", "--no-install"],
			FLAG,
			join(project, "web"),
		);
		expect(stdout.slice(stdout.indexOf("Next:"))).toMatch(
			/^Next:\n {2}1\. cd \.\.\n {2}2\. npm install -E tiny-photos@1\.2\.3\n {2}3\. server/,
		);
		expect(existsSync(join(project, "web/photos.ts"))).toBe(true);
	});

	test("adds no files when the packages can't be installed", async () => {
		viteProject();
		const before = contents();
		const { code, stderr } = await add(
			["--template", "photo-upload", "-y"],
			// This registry has no packages.
			{ ...FLAG, npm_config_registry: `${npmUrl}/missing` },
		);
		expect(code).toBe(1);
		expect(stderr).toContain(
			"ERROR: Could not install the packages of photo-upload with npm (E404). No files were added.\n",
		);
		expect(contents()).toEqual(before);
	});

	test("changes nothing when a file exists", async () => {
		viteProject();
		write("web/photos.ts", "mine\n");
		const before = contents();
		const { stderr } = await addPhotos();
		expect(stderr).toContain(
			"ERROR: This project already has web/photos.ts. Nothing was changed.\n",
		);
		expect(contents()).toEqual(before);
	});

	test("keeps a private bucket, and refuses one that is public", async () => {
		const withBucket = (bucket: string) =>
			NEON_TS.replace(
				"  auth: true,\n",
				`  auth: true,\n  buckets: {\n    photos: ${bucket},\n  },\n`,
			);
		viteProject(withBucket('{ access: "public_read" }'));
		const before = contents();
		const refused = await addPhotos(["--no-install"]);
		expect(refused.stderr).toContain(
			"ERROR: buckets.photos in neon.ts is not declared as private, and photo-upload stores private files in it. Rename that bucket, then run this again. Nothing was changed.\n",
		);
		expect(contents()).toEqual(before);

		viteProject(withBucket('{ access: "private" }'));
		expect((await addPhotos(["--no-install"])).code).toBe(0);
		expect(read("neon.ts")).toBe(withBucket('{ access: "private" }'));
	});

	test("prints what it could not add to neon.ts, and the install it skipped", async () => {
		const computed =
			"const more = {};\nexport default { ...more, auth: true };\n";
		viteProject(computed);
		const { stdout } = await addPhotos(["--no-install", "-o", "json"]);
		expect(read("neon.ts")).toBe(computed);
		expect(JSON.parse(stdout)).toMatchObject({
			template: "photo-upload",
			files: ["server/photos.ts", "web/photos.ts"],
			config: null,
			installed: false,
			next_steps: [
				"npm install -E tiny-photos@1.2.3",
				'neon.ts: add photos: { access: "private" } to buckets. The files are only safe in a private bucket.',
				'server/index.ts: export * from "./photos";',
				"npm run db:generate -- --name photos",
				"npm run setup",
			],
		});
	});

	test("needs no name, and takes no flags of a function", async () => {
		viteProject();
		const named = await addPhotos(["photos", "--no-install"]);
		expect(named.code).toBe(0);
		expect(named.stderr).toContain("so the name photos isn't used.\n");
		for (const args of [
			["--name", "Photos"],
			["--operation", "read"],
			["--no-add-to-config"],
		]) {
			const { stderr } = await addPhotos(args);
			expect(stderr).toContain("adds files to the app, not a function");
		}
	});
});
