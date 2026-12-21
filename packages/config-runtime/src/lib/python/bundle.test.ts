import { spawnSync } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unzipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	buildPythonFunctionBundle,
	PYTHON_BUNDLE_LIMITS,
	pythonBundleOptionsFor,
	zipStagedBundle,
} from "./bundle.js";
import {
	failure,
	findTestPython,
	findTestUv,
	offlineUvEnv,
	UV_SKIP_REASON,
	writeTree,
	writeWheel,
} from "./test-utils.js";

let root: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "neon-python-bundle-test-"));
});
afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

/** Each entry's Unix mode, read from the ZIP's central directory. */
const unixModes = (zip: Uint8Array): Map<string, number> => {
	const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
	let end = zip.length - 22;
	while (view.getUint32(end, true) !== 0x06054b50) end -= 1;
	const entries = view.getUint16(end + 10, true);
	let offset = view.getUint32(end + 16, true);
	const modes = new Map<string, number>();
	for (let i = 0; i < entries; i += 1) {
		const nameLength = view.getUint16(offset + 28, true);
		const extraLength = view.getUint16(offset + 30, true);
		const commentLength = view.getUint16(offset + 32, true);
		const external = view.getUint32(offset + 38, true);
		const name = new TextDecoder().decode(
			zip.subarray(offset + 46, offset + 46 + nameLength),
		);
		modes.set(name, (external >>> 16) & 0o7777);
		offset += 46 + nameLength + extraLength + commentLength;
	}
	return modes;
};

describe("zipStagedBundle", () => {
	test("keeps each file's Unix mode", async () => {
		writeTree(root, {
			"main.py": "app = 1\n",
			".neon/site-packages/bin/tool": "#!/usr/bin/python3.14\n",
		});
		chmodSync(join(root, ".neon/site-packages/bin/tool"), 0o755);
		chmodSync(join(root, "main.py"), 0o644);
		const archive = await zipStagedBundle("api", root);
		expect(archive.files).toBe(2);
		const modes = unixModes(archive.zip);
		expect(modes.get("main.py")).toBe(0o644);
		expect(modes.get(".neon/site-packages/bin/tool")).toBe(0o755);
		expect(Object.keys(unzipSync(archive.zip)).sort()).toEqual([
			".neon/site-packages/bin/tool",
			"main.py",
		]);
	});

	test("writes a readable ZIP64 bundle with executable modes at 65,535 files", {
		timeout: 90_000,
	}, async () => {
		const tool = "#!/usr/bin/python3.14\n";
		writeTree(root, { "bin/tool": tool });
		chmodSync(join(root, "bin/tool"), 0o755);
		const data = join(root, "data");
		mkdirSync(data);
		for (let i = 0; i < 65_534; i++) writeFileSync(join(data, `${i}`), "");

		const { zip, files } = await zipStagedBundle("api", root);
		expect(files).toBe(65_535);
		// At exactly 0xffff, some readers still extract every file without ZIP64.
		// Check the locator immediately before the classic end record as well.
		const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
		expect(view.getUint32(zip.length - 22 - 20, true)).toBe(0x07064b50);
		const extracted = unzipSync(zip);
		expect(Object.keys(extracted)).toHaveLength(files);
		expect(new TextDecoder().decode(extracted["bin/tool"])).toBe(tool);
		expect(unixModes(zip).get("bin/tool")).toBe(0o755);
	});

	test("accepts exact limits and rejects a ZIP one byte too large", async () => {
		writeTree(root, { "main.py": "app = 1\n" });
		const { zip } = await zipStagedBundle("api", root);
		const limits = {
			maxEntries: 1,
			maxTotalBytes: 8,
			maxZipBytes: zip.length,
		};
		await expect(
			zipStagedBundle("api", root, limits),
		).resolves.toMatchObject({ files: 1 });
		await expect(
			zipStagedBundle("api", root, {
				...limits,
				maxZipBytes: zip.length - 1,
			}),
		).rejects.toThrow(/compressed; the limit is/);
	});

	test("a bundle over a limit names its largest parts", async () => {
		writeTree(root, {
			"main.py": "app = 1\n",
			".neon/site-packages/bigpkg/data.bin": "x".repeat(4096),
			".neon/site-packages/small/__init__.py": "",
		});
		const message = await failure(
			zipStagedBundle("api", root, {
				...PYTHON_BUNDLE_LIMITS,
				maxTotalBytes: 1024,
			}),
		);
		expect(message).toContain(
			'Function "api" bundle is more than 0.0 MiB uncompressed, the limit.',
		);
		expect(message).toContain("Largest parts:");
		expect(message.indexOf("bigpkg")).toBeLessThan(
			message.indexOf("small"),
		);

		const tooMany = await failure(
			zipStagedBundle("api", root, {
				...PYTHON_BUNDLE_LIMITS,
				maxEntries: 2,
			}),
		);
		expect(tooMany).toContain("has more than 2 files");
	});
});

describe("zipStagedBundle with what a build leaves behind", () => {
	test.skipIf(process.platform === "win32")(
		"a symlink is refused, naming it and the build",
		async () => {
			writeTree(root, {
				"main.py": "app = 1\n",
				"node_modules/x/cli.js": "",
			});
			mkdirSync(join(root, "node_modules/.bin"), { recursive: true });
			symlinkSync("../x/cli.js", join(root, "node_modules/.bin/x"));
			const message = await failure(zipStagedBundle("api", root));
			expect(message).toContain(
				'Function "api": the bundle has node_modules/.bin/x, which is a symlink. The build command left it there',
			);
		},
	);
});

describe("pythonBundleOptionsFor", () => {
	test("takes the function's entrypoint, else main:app", () => {
		expect(
			pythonBundleOptionsFor({
				slug: "api",
				source: "./api",
				env: {},
			}),
		).toEqual({
			slug: "api",
			source: "./api",
			entrypoint: "main:app",
			build: undefined,
			env: {},
		});
		expect(
			pythonBundleOptionsFor({
				slug: "api",
				source: "./api",
				entrypoint: "main:app",
				build: "make",
				env: { A: "1" },
			}),
		).toEqual({
			slug: "api",
			source: "./api",
			entrypoint: "main:app",
			build: "make",
			env: { A: "1" },
		});
	});
});

const uv = findTestUv();
const python = findTestPython();

describe.skipIf(uv === undefined || python === undefined)(
	`buildPythonFunctionBundle ${uv && python ? "" : UV_SKIP_REASON}`,
	() => {
		let env: NodeJS.ProcessEnv;
		let project: string;
		beforeEach(() => {
			const wheels = join(root, "wheels");
			env = offlineUvEnv(wheels, join(root, "uv-cache"));
			writeWheel(wheels, { name: "purelib", version: "1.0" });
			writeWheel(wheels, {
				name: "toolbox",
				version: "3.0",
				entryPoints: "[console_scripts]\ntoolbox = toolbox:main\n",
				files: { "toolbox/__init__.py": "def main(): pass\n" },
			});
			project = join(root, "api");
			writeTree(project, {
				"pyproject.toml":
					'[project]\nname = "api"\nversion = "0.1.0"\nrequires-python = ">=3.14"\ndependencies = ["purelib", "toolbox"]\n',
				"main.py": "import purelib\napp = object()\n",
				"neon.ts": "export default {};\n",
			});
			const locked = spawnSync(uv ?? "uv", ["lock"], {
				cwd: project,
				env,
				encoding: "utf8",
			});
			expect(locked.status, locked.stderr).toBe(0);
		});

		const build = (
			overrides: { entrypoint?: string; build?: string } = {},
		) =>
			buildPythonFunctionBundle({
				slug: "api",
				source: project,
				entrypoint: overrides.entrypoint ?? "main:app",
				build: overrides.build,
				uv,
				python,
				processEnv: env,
			});

		test("packages the source, its locked packages, function.json and bytecode", async () => {
			const progress: string[] = [];
			const bundle = await buildPythonFunctionBundle({
				slug: "api",
				source: project,
				entrypoint: "main:app",
				uv,
				python,
				processEnv: env,
				onProgress: (line) => progress.push(line),
			});
			const files = unzipSync(bundle.zip);
			const names = Object.keys(files);
			expect(names).toContain("main.py");
			expect(names).toContain("uv.lock");
			expect(names).not.toContain("neon.ts");
			expect(names).toContain(".neon/site-packages/purelib/__init__.py");
			expect(names).toContain(".neon/site-packages/bin/toolbox");
			expect(
				names.some((name) => name.startsWith("__pycache__/main.")),
			).toBe(true);
			expect(new TextDecoder().decode(files[".neon/function.json"])).toBe(
				'{"format": 1, "app": "main:app", "python": "3.14"}\n',
			);
			expect(
				unixModes(bundle.zip).get(".neon/site-packages/bin/toolbox"),
			).toBe(0o755);
			expect(bundle.distributions.map((d) => d.name)).toEqual([
				"purelib",
				"toolbox",
			]);
			expect(progress.at(-1)).toMatch(/^Bundle: \d+ files, /);
			// The developer's directory is untouched.
			expect(
				spawnSync("ls", ["-A", project], { encoding: "utf8" }).stdout,
			).toBe("main.py\nneon.ts\npyproject.toml\nuv.lock\n");
		});

		test("runs the build command in the copy and ships what it writes", async () => {
			const bundle = await build({
				build: "mkdir -p static && echo built > static/app.css",
			});
			expect(
				new TextDecoder().decode(
					unzipSync(bundle.zip)["static/app.css"],
				),
			).toBe("built\n");
		});

		test("packages a uv workspace member, its workspace dependency and its src layout", async () => {
			const UV_BUILD =
				'[build-system]\nrequires = ["uv_build>=0.9,<1"]\nbuild-backend = "uv_build"\n';
			const repo = join(root, "repo");
			writeTree(repo, {
				"pyproject.toml":
					'[project]\nname = "repo"\nversion = "0"\nrequires-python = ">=3.14"\n[tool.uv]\npackage = false\n[tool.uv.workspace]\nmembers = ["functions/*", "libs/*"]\n',
				"functions/web/pyproject.toml": `[project]\nname = "web"\nversion = "0.1.0"\nrequires-python = ">=3.14"\ndependencies = ["shared", "purelib"]\n[tool.uv.sources]\nshared = { workspace = true }\n${UV_BUILD}`,
				"functions/web/src/web/__init__.py": "",
				"functions/web/src/web/main.py":
					"from shared import X\napp = X\n",
				"libs/shared/pyproject.toml": `[project]\nname = "shared"\nversion = "0.1.0"\nrequires-python = ">=3.14"\n${UV_BUILD}`,
				"libs/shared/src/shared/__init__.py": "X = 1\n",
			});
			const locked = spawnSync(uv ?? "uv", ["lock"], {
				cwd: repo,
				env,
				encoding: "utf8",
			});
			expect(locked.status, locked.stderr).toBe(0);
			const source = join(repo, "functions/web");
			const before = spawnSync("ls", ["-AR", source], {
				encoding: "utf8",
			}).stdout;

			const bundle = await buildPythonFunctionBundle({
				slug: "web",
				source,
				entrypoint: "web.main:app",
				uv,
				python,
				processEnv: env,
			});
			const files = unzipSync(bundle.zip);
			const names = Object.keys(files);
			expect(names).toContain("src/web/main.py");
			expect(names).toContain(".neon/site-packages/shared/__init__.py");
			expect(
				new TextDecoder().decode(files[".neon/site-packages/web.pth"]),
			).toBe("/opt/function/src\n");
			// The project's own metadata ships, but it isn't one of its dependencies.
			expect(
				names.some((name) =>
					name.startsWith(".neon/site-packages/web-0.1.0.dist-info/"),
				),
			).toBe(true);
			expect(bundle.distributions.map((d) => d.name)).toEqual([
				"purelib",
				"shared",
			]);
			// Nothing was built in the developer's tree.
			expect(
				spawnSync("ls", ["-AR", source], { encoding: "utf8" }).stdout,
			).toBe(before);
		});

		test("a build sees an empty function variable as unset, as the deployment will", async () => {
			const bundle = await buildPythonFunctionBundle({
				slug: "api",
				source: project,
				entrypoint: "main:app",
				// A shell test of whether the variable exists at all.
				build: `if [ -z "$\{OPTIONAL+x}" ]; then echo unset > state.txt; else echo set > state.txt; fi`,
				env: { OPTIONAL: "" },
				uv,
				python,
				processEnv: { ...env, OPTIONAL: "from the shell" },
			});
			expect(
				new TextDecoder().decode(unzipSync(bundle.zip)["state.txt"]),
			).toBe("unset\n");
		});

		test("without a uv.lock, fails saying to run uv lock", async () => {
			rmSync(join(project, "uv.lock"));
			const message = await failure(build({ build: "true" }));
			expect(message).toContain("no uv.lock");
			expect(message).toContain("Run `uv lock`");
		});

		test("refuses an entrypoint whose module isn't in the bundle", async () => {
			const message = await failure(build({ entrypoint: "server:app" }));
			expect(message).toContain("server");
		});
	},
);
