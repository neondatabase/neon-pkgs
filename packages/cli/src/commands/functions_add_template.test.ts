import { type ChildProcess, execFileSync, spawn } from "node:child_process";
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
		if (request.url?.startsWith("/slow/")) return; // Never answers.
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
	{
		cwd = project,
		onStart,
	}: { cwd?: string; onStart?: (child: ChildProcess) => void } = {},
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
			onStart?.(child);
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

describe("neon functions add --template", { timeout: 60_000 }, () => {
	test("installs what `functions new` installs, with and without experiments", async () => {
		const created = await neon([
			"functions",
			"new",
			"notes",
			"--slug",
			"ideas",
			"--no-install",
		]);
		expect(created.code).toBe(0);
		const expected = contents();
		for (const extra of [{}, FLAG]) {
			rmSync(project, { recursive: true });
			mkdirSync(project);
			write("package.json", '{ "name": "plain" }\n');
			const added = await add(
				["ideas", "--template", "notes", "--no-install"],
				extra,
			);
			expect(added.stdout).toBe(created.stdout);
			expect(contents()).toEqual(expected);
		}
	});

	test("takes the slug from the template, and its operations from flags", async () => {
		await add([
			"--template",
			"notes",
			"--operation",
			"health",
			"--no-install",
		]);
		expect(readdirSync(join(project, "functions/notes")).sort()).toEqual([
			"health.ts",
			"index.ts",
		]);
	});

	test("never overwrites a file or a declaration", async () => {
		write("functions/hello/index.ts", "mine\n");
		const before = contents();
		const file = await add(["--template", "hello", "--no-install"]);
		expect(file).toMatchObject({
			code: 1,
			stderr: "ERROR: functions/hello already has different index.ts. Nothing was changed. Pass another slug.\n",
		});
		expect(contents()).toEqual(before);

		viteProject();
		const declared = contents();
		const { stderr } = await add([
			"api",
			"--template",
			"hello",
			"--no-install",
		]);
		expect(stderr).toBe(
			"ERROR: neon.ts already declares api. Nothing was changed. Pass another slug.\n",
		);
		expect(contents()).toEqual(declared);
	});

	test("refuses the flags of a handler file, and still needs a slug without a template", async () => {
		const both = await add(["--template", "hello", "--source", "a.ts"]);
		expect(both.stderr).toContain(
			"Arguments template and source are mutually exclusive",
		);
		const neither = await add([]);
		expect(neither.code).toBe(1);
		expect(neither.stderr).toMatch(
			/^neon functions add \[slug\][\s\S]*\nERROR: Pass a slug, or --template <id> to install a template\n$/,
		);
	});

	test("an unknown template lists close matches", async () => {
		const near = await add(["--template", "photo-upload"]);
		expect(near.stderr).toBe(
			"ERROR: Unknown function template. Close matches: uploads. `neon functions templates list` shows all of them.\n",
		);
		const typo = await add(["--template", "helo"]);
		expect(typo.stderr).toContain("Did you mean hello?");
		const none = await add(["--template", "zzzzzz"]);
		expect(none.stderr).toBe(
			"ERROR: Unknown function template. `neon functions templates list` shows all of them.\n",
		);
	});
});

describe("in a project with @neon/vite", { timeout: 60_000 }, () => {
	test("without NEON_EXPERIMENTAL it is a project like any other", async () => {
		viteProject();
		const unknown = await add(["--template", "photo-upload"]);
		expect(unknown.stderr).toContain("Close matches: uploads.");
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
			const { code, stdout } = await add(["--template", template], FLAG);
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
		expect(stderr).toBe(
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
		expect(one.stderr).toBe(
			"ERROR: hello imports server/auth, which this project doesn't have. Nothing was changed. `neon functions new hello` installs the plain template.\n",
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
	const addPhotos = (args: string[] = []) =>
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
		const { stdout, stderr } = await addPhotos(["-o", "json"]);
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
			{ cwd: join(project, "web") },
		);
		expect(stdout.slice(stdout.indexOf("Next:"))).toMatch(
			/^Next:\n {2}1\. cd \.\.\n {2}2\. npm install -E tiny-photos@1\.2\.3\n {2}3\. server/,
		);
		expect(existsSync(join(project, "web/photos.ts"))).toBe(true);
	});

	test("puts everything back when the packages can't be installed", async () => {
		viteProject();
		write(
			"package-lock.json",
			'{ "lockfileVersion": 3, "packages": {} }\n',
		);
		const before = contents();
		const { code, stderr } = await add(
			["--template", "photo-upload"],
			// This registry has no packages.
			{ ...FLAG, npm_config_registry: `${npmUrl}/missing` },
		);
		expect(code).toBe(1);
		expect(stderr).toContain(
			"ERROR: Could not install the packages of photo-upload with npm (E404). The files of the project are as they were. `npm install` cleans up node_modules.\n",
		);
		expect(contents()).toEqual(before);
	});

	test("puts everything back when it is stopped during the install", async () => {
		viteProject();
		const before = contents();
		const { code, stderr } = await neon(
			["functions", "add", "--template", "photo-upload"],
			{ ...FLAG, npm_config_registry: `${npmUrl}/slow` },
			{
				onStart: (child) =>
					npmRegistry.on("request", function stop({ url }) {
						if (!url?.startsWith("/slow/")) return;
						npmRegistry.off("request", stop);
						expect(contents()).not.toEqual(before);
						write("web/other.ts", "someone else's\n");
						child.kill("SIGTERM");
					}),
			},
		);
		expect(code).toBe(1);
		expect(stderr).toContain(
			"ERROR: Interrupted. The files of the project are as they were. `npm install` cleans up node_modules.\n",
		);
		expect(contents()).toEqual({
			...before,
			web: "",
			"web/other.ts": "someone else's\n",
		});
	});

	test("changes nothing when a file exists", async () => {
		viteProject();
		write("web/photos.ts", "mine\n");
		const before = contents();
		const { stderr } = await addPhotos();
		expect(stderr).toBe(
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
		expect(refused.stderr).toBe(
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

	test("takes no slug, and names the plain template elsewhere", async () => {
		const plain = await addPhotos();
		expect(plain).toMatchObject({
			code: 1,
			stderr: "ERROR: photo-upload needs a project with @neon/vite. In this one, use `neon functions add --template uploads`.\n",
		});
		expect(Object.keys(contents())).toEqual(["package.json"]);
		viteProject();
		for (const args of [["photos"], ["--operation", "read"]]) {
			const { stderr } = await addPhotos(args);
			expect(stderr).toContain(
				"so it takes no slug, --operation or --all-operations",
			);
		}
	});
});
