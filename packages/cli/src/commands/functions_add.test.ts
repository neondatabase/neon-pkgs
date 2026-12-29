import { execFileSync, spawn } from "node:child_process";
import {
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
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
} from "vitest";
import { FIXTURE_REGISTRY_DIR } from "../test_utils/registry";

const CLI = join(process.cwd(), "dist/cli.js");
const FLAG = { NEON_EXPERIMENTAL: "1" };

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
					env: {
						PATH: process.env.PATH ?? "",
						HOME: root,
						USERPROFILE: root,
						XDG_CONFIG_HOME: join(root, ".config"),
						CI: "true",
						NO_COLOR: "1",
						NO_UPDATE_NOTIFIER: "1",
						NEON_FUNCTION_REGISTRY_DIR: FIXTURE_REGISTRY_DIR,
						npm_config_registry: npmUrl,
						npm_config_cache: join(root, "npm-cache"),
						npm_config_audit: "false",
						...extra,
					},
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
		["help", ["--help"], 0],
		["a template", ["notes", "--no-install"], 0],
		["a template under a slug", ["ideas", "--template", "notes"], 0],
		["a template with --slug", ["notes", "--slug", "ideas"], 0],
		["a function of your own", ["ideas", "-o", "json"], 0],
		["your own file", ["ideas", "--source", "src/ideas.ts"], 0],
		["no argument", [], 1],
		["nearly a template", ["helo"], 1],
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

	test("the argument is a template, or else the slug of a function of your own", async () => {
		const template = await add(["notes"]);
		expect(template.stdout).toContain("Notes API (Neon)");
		expect(read("neon.ts")).toContain(
			'source: "./functions/notes/index.ts"',
		);

		const { code, stdout, stderr } = await add(["ideas", "-o", "json"]);
		expect(code).toBe(0);
		expect(stderr).toContain(
			"There is no template ideas, so this adds a function of your own.\nCreated functions/ideas.ts.\n",
		);
		expect(JSON.parse(stdout)).toMatchObject({
			template: null,
			functions: [
				{ slug: "ideas", name: "ideas", source: "functions/ideas.ts" },
			],
			config: { path: "neon.ts", action: "updated" },
		});
		expect(read("neon.ts")).toContain('source: "./functions/ideas.ts"');
	});

	test("takes a name with the letters of a template ID", async () => {
		expect((await add(["stone"])).code).toBe(0);
		expect(existsSync(join(project, "functions/stone.ts"))).toBe(true);
	});

	test.each([
		"helo",
		"hlelo",
		"note",
		"my-api",
	])("%s is no template and creates nothing", async (name) => {
		const before = contents();
		const { code, stderr } = await add([name]);
		expect(code).toBe(1);
		expect(stderr).toContain("Available templates: hello, notes,");
		expect(stderr).toContain(
			"`neon functions add <slug> --source functions/<slug>.ts`",
		);
		expect(contents()).toEqual(before);
	});

	test("never takes the argument for a slug next to a flag of a template", async () => {
		for (const flag of [["--slug", "a"], ["--force"], ["--dir", "a"]]) {
			const { code, stderr } = await add(["ideas", ...flag]);
			expect(code).toBe(1);
			expect(stderr).toContain("Unknown function template");
			expect(stderr).not.toContain("--source");
		}
	});

	test("without a connection, only --source adds a function of your own", async () => {
		const offline = {
			NEON_FUNCTION_REGISTRY_DIR: "",
			NEON_FUNCTION_REGISTRY_URL: "http://127.0.0.1:9/registry.json",
		};
		const before = contents();
		const { code, stderr } = await add(["ideas"], offline);
		expect(code).toBe(1);
		expect(stderr).toContain(
			"`neon functions add <slug> --source functions/<slug>.ts`",
		);
		expect(contents()).toEqual(before);
		const own = await add(
			["ideas", "--source", "functions/ideas.ts"],
			offline,
		);
		expect(own.code).toBe(0);
		expect(read("functions/ideas.ts")).toContain("export default");
	});

	test("takes one slug, a name, and the flags of one kind", async () => {
		await add(["ideas", "--template", "hello", "--name", "My ideas"]);
		expect(read("neon.ts")).toContain('name: "My ideas"');
		expect(read("functions/ideas/index.ts")).toBeTruthy();
		for (const [args, message] of [
			[["a", "--template", "hello", "--slug", "b"], "Pass the slug once"],
			[["mailer", "--name", "Mail"], "--name is for one function"],
			[["a", "--source", "a.ts", "--dir", "b"], "mutually exclusive"],
			[
				["hello", "--config", "other.ts"],
				"passed as --config does not exist",
			],
		] satisfies [string[], string][]) {
			const { code, stderr } = await add(args);
			expect(code).toBe(1);
			expect(stderr).toContain(message);
		}
	});

	test("installs only when asked, and exits with 1 when that fails", async () => {
		for (const args of [["mailer"], ["ideas"]]) {
			restart();
			const skipped = await add([...args, "-o", "json"]);
			expect(skipped.code).toBe(0);
			expect(JSON.parse(skipped.stdout).next_steps[0]).toContain(
				"npm install",
			);
			restart();
			// The registry of this test has none of these packages.
			const failed = await add([...args, "-y", "-o", "json"]);
			expect(failed.code).toBe(1);
			expect(JSON.parse(failed.stdout)).toMatchObject({
				installed: false,
				config: { action: "created" },
			});
		}
	});
});

describe("in a project with @neon/vite", { timeout: 60_000 }, () => {
	test("without NEON_EXPERIMENTAL it is a project like any other", async () => {
		viteProject();
		const unknown = await add(["--template", "photo-upload"]);
		expect(unknown.stderr).toContain("Unknown function template");
		const { stdout, stderr } = await add([
			"--template",
			"hello",
			"--no-install",
		]);
		expect(stdout).toContain("neon config apply");
		expect(`${stdout}${stderr}${unknown.stderr}`).not.toContain("vite");
		expect(read("functions/hello/index.ts")).toBe(
			readFileSync(
				join(FIXTURE_REGISTRY_DIR, "hello/functions/index.ts"),
				"utf8",
			),
		);
		const help = await add(["--help"]);
		expect(await add(["--help"], FLAG)).toEqual(help);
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
			const { code, stdout } = await add([template, "-y"], FLAG);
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
		add(["photo-upload", ...args], FLAG);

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
			["photo-upload", "-y"],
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

	test("takes no slug and no flags of a template", async () => {
		viteProject();
		for (const args of [
			["--slug", "photos"],
			["--name", "Photos"],
			["--operation", "read"],
			["--no-add-to-config"],
		]) {
			const { stderr } = await addPhotos(args);
			expect(stderr).toContain("adds files to the app, not a function");
		}
	});
});
