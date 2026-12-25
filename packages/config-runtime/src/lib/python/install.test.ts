import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	assertNoBuildMachinePaths,
	checkInstalledWheels,
	consoleScripts,
	installDependencies,
	pyprojectName,
	removeLocalPathRecords,
	rewriteConsoleScripts,
	spellings,
	writeConsoleScripts,
} from "./install.js";
import {
	failure,
	findTestUv,
	offlineUvEnv,
	UV_SKIP_REASON,
	writeTree,
	writeWheel,
} from "./test-utils.js";

let root: string;
beforeEach(() => {
	root = mkdtempSync(join(realpathSync(tmpdir()), "neon-install-"));
});
afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

/** A `.dist-info` as an installer leaves it, for the checks that read them. */
const distInfo = (
	site: string,
	name: string,
	version: string,
	tags: string[],
	extra: Record<string, string> = {},
) => {
	const dir = `${name.replace(/-/g, "_")}-${version}.dist-info`;
	writeTree(site, {
		[`${dir}/METADATA`]: `Metadata-Version: 2.1\nName: ${name}\nVersion: ${version}\n`,
		[`${dir}/WHEEL`]: `Wheel-Version: 1.0\n${tags.map((tag) => `Tag: ${tag}`).join("\n")}\n`,
		...Object.fromEntries(
			Object.entries(extra).map(([file, text]) => [
				`${dir}/${file}`,
				text,
			]),
		),
	});
};

describe("pyprojectName", () => {
	test("reads [project] name, whatever the version is", () => {
		expect(
			pyprojectName(
				'[build-system]\nname = "not-this"\n\n[project]\nname = "api"  # the app\ndynamic = ["version"]\n',
			),
		).toBe("api");
		expect(pyprojectName("[project]\nname = 'web'\n")).toBe("web");
	});

	test("leaves anything else to uv", () => {
		expect(pyprojectName('[tool.uv]\nname = "x"\n')).toBeUndefined();
		expect(pyprojectName('project = { name = "x" }\n')).toBeUndefined();
	});
});

describe("checkInstalledWheels", () => {
	test("checks the project's own metadata but doesn't list it", async () => {
		const site = join(root, "site");
		distInfo(site, "My_App", "0.1.0", ["py3-none-any"]);
		distInfo(site, "six", "1.0", ["py3-none-any"]);
		const distributions = await checkInstalledWheels("api", site, "my-app");
		expect(distributions.map(({ name }) => name)).toEqual(["six"]);
	});

	test("accepts pure-Python wheels and manylinux arm64 wheels", async () => {
		const site = join(root, "site");
		distInfo(site, "six", "1.17.0", ["py2-none-any", "py3-none-any"]);
		distInfo(site, "SQLAlchemy", "2.1.9", [
			"cp314-cp314-manylinux_2_17_aarch64",
			"cp314-cp314-manylinux2014_aarch64",
		]);
		distInfo(site, "ruff", "0.9.0", ["py3-none-manylinux_2_28_aarch64"]);
		distInfo(site, "built-pure", "1.0", ["py3-none-any"], {
			"uv_build.json": "{}",
		});
		const distributions = await checkInstalledWheels("api", site);
		expect(distributions.map(({ name, built }) => [name, built])).toEqual([
			["built-pure", true],
			["ruff", false],
			["six", false],
			["SQLAlchemy", false],
		]);
	});

	test("names every incompatible wheel and explains how to supply a prebuilt wheel", async () => {
		const site = join(root, "site");
		distInfo(site, "psycopg2", "2.9.11", ["cp314-cp314-linux_aarch64"], {
			"uv_build.json": "{}",
		});
		distInfo(site, "local", "1.0", ["cp314-cp314-linux_aarch64"]);
		distInfo(site, "macos-only", "1.0", ["cp314-cp314-macosx_15_0_arm64"]);
		distInfo(site, "x86", "1.0", ["cp314-cp314-manylinux_2_17_x86_64"]);
		distInfo(site, "musl", "1.0", ["cp314-cp314-musllinux_1_2_aarch64"]);
		distInfo(site, "fine", "1.0", ["py3-none-any"]);
		const message = await failure(checkInstalledWheels("api", site));
		expect(message).toContain(
			"manylinux wheels for Linux arm64 (aarch64) and Python 3.14",
		);
		expect(message).toContain(
			"- psycopg2 2.9.11 was built from source on this machine (cp314-cp314-linux_aarch64).",
		);
		expect(message).toContain(
			"  Use psycopg (which uses the runtime's libpq) or psycopg2-binary instead.",
		);
		expect(message).toContain(
			"- local 1.0 has an incompatible wheel (cp314-cp314-linux_aarch64).",
		);
		expect(message).toContain("- macos-only 1.0");
		expect(message).toContain("- x86 1.0");
		expect(message).toContain("- musl 1.0");
		expect(message).not.toContain("fine");
		expect(message).toContain("uv add --no-sync <path-to-wheel.whl>");
		expect(message).toContain(
			"https://neon.com/docs/compute/functions/python#dependencies-with-compiled-code",
		);
	});

	test.each([
		["mysqlclient", "pymysql"],
		["cx_Oracle", "oracledb"],
	])("suggests a replacement for %s", async (name, replacement) => {
		const site = join(root, "site");
		distInfo(site, name, "1.0", ["cp314-cp314-macosx_15_0_arm64"]);
		const message = await failure(checkInstalledWheels("api", site));
		expect(message).toContain(`Use ${replacement} instead.`);
	});
});

describe("rewriteConsoleScripts", () => {
	test("points every Python script at the runtime's interpreter, keeping its mode", async () => {
		const bin = join(root, "bin");
		const home = homedir();
		writeTree(bin, {
			alembic: `#!${home}/.local/share/uv/python/cpython-3.14/bin/python3.14\n# -*- coding: utf-8 -*-\nimport sys\n`,
			"env-style": "#!/usr/bin/env python3\nprint(1)\n",
			trampoline: `#!/bin/sh\n'''exec' "${home}/my python/bin/python3.14" "$0" "$@"\n' '''\nimport sys\n`,
			"shell-script": "#!/bin/sh\necho hi\n",
			binary: "\u007fELF...",
		});
		chmodSync(join(bin, "alembic"), 0o755);
		const rewritten = await rewriteConsoleScripts(bin);
		expect(rewritten).toEqual(["alembic", "env-style", "trampoline"]);
		expect(readFileSync(join(bin, "alembic"), "utf8")).toBe(
			"#!/usr/bin/python3.14\n# -*- coding: utf-8 -*-\nimport sys\n",
		);
		expect(statSync(join(bin, "alembic")).mode & 0o777).toBe(0o755);
		expect(readFileSync(join(bin, "trampoline"), "utf8")).toBe(
			"#!/usr/bin/python3.14\nimport sys\n",
		);
		expect(readFileSync(join(bin, "shell-script"), "utf8")).toBe(
			"#!/bin/sh\necho hi\n",
		);
	});

	test("keeps interpreter flags, and leaves a script that only mentions python alone", async () => {
		const bin = join(root, "bin");
		const home = homedir();
		writeTree(bin, {
			"flag-names-python": `#!${home}/py/bin/python3.14 -W ignore::DeprecationWarning:python\nimport sys\n`,
			"env-flags": "#!/usr/bin/env -S python3 -u\nimport sys\n",
			"trampoline-flags": `#!/bin/sh\n'''exec' "${home}/my python/bin/python3.14" -s "$0" "$@"\n' '''\nimport sys\n`,
			"mentions-python": "#!/bin/sh # python helper\necho hi\n",
			"python-dir":
				"#!C:\\Program Files\\Python 3.14\\bin\\sh.exe\necho hi\n",
		});
		await expect(rewriteConsoleScripts(bin)).resolves.toEqual([
			"env-flags",
			"flag-names-python",
			"trampoline-flags",
		]);
		// Linux passes a shebang's arguments as one, so two go through the exec form.
		expect(readFileSync(join(bin, "flag-names-python"), "utf8")).toBe(
			`#!/bin/sh\n'''exec' /usr/bin/python3.14 -W ignore::DeprecationWarning:python "$0" "$@"\n' '''\nimport sys\n`,
		);
		expect(readFileSync(join(bin, "env-flags"), "utf8")).toBe(
			"#!/usr/bin/python3.14 -u\nimport sys\n",
		);
		expect(readFileSync(join(bin, "trampoline-flags"), "utf8")).toBe(
			"#!/usr/bin/python3.14 -s\nimport sys\n",
		);
		expect(readFileSync(join(bin, "mentions-python"), "utf8")).toBe(
			"#!/bin/sh # python helper\necho hi\n",
		);
	});

	test("knows the interpreter it installed with, spaces and all", async () => {
		const bin = join(root, "bin");
		const python =
			"C:\\Users\\Jane Doe\\AppData\\Local\\neon\\python\\cpython-3.14\\python.exe";
		writeTree(bin, {
			plain: `#!${python} -s\r\nimport sys\r\n`,
			gui: "#!C:\\Users\\Jane Doe\\AppData\\Local\\neon\\python\\cpython-3.14\\pythonw.exe\nimport sys\n",
			other: "#!C:\\Users\\Jane Doe\\tools\\sh.exe\necho hi\n",
		});
		await expect(rewriteConsoleScripts(bin, python)).resolves.toEqual([
			"gui",
			"plain",
		]);
		expect(readFileSync(join(bin, "plain"), "utf8")).toBe(
			"#!/usr/bin/python3.14 -s\nimport sys\r\n",
		);
		expect(readFileSync(join(bin, "gui"), "utf8")).toBe(
			"#!/usr/bin/python3.14\nimport sys\n",
		);
	});

	test("reads the exec form's interpreter as the shell does", async () => {
		const bin = join(root, "bin");
		writeTree(bin, {
			quoted: `#!/bin/sh\n'''exec' '/Users/O'\\''Connor/py/bin/python3.14' -s -u "$0" "$@"\n' '''\nimport sys\n`,
		});
		await expect(rewriteConsoleScripts(bin)).resolves.toEqual(["quoted"]);
		expect(readFileSync(join(bin, "quoted"), "utf8")).toBe(
			`#!/bin/sh\n'''exec' /usr/bin/python3.14 -s -u "$0" "$@"\n' '''\nimport sys\n`,
		);
	});

	test("keeps the bytes after the shebang as they are", async () => {
		const bin = join(root, "bin");
		mkdirSync(bin, { recursive: true });
		const body = Buffer.from([
			0x0a, 0x23, 0xe9, 0xff, 0x00, 0x50, 0x4b, 0x0a,
		]);
		writeFileSync(
			join(bin, "zipapp"),
			Buffer.concat([Buffer.from("#!python"), body]),
		);
		await expect(rewriteConsoleScripts(bin)).resolves.toEqual(["zipapp"]);
		expect(readFileSync(join(bin, "zipapp"))).toEqual(
			Buffer.concat([Buffer.from("#!/usr/bin/python3.14"), body]),
		);
	});

	test("does nothing without a bin directory", async () => {
		await expect(
			rewriteConsoleScripts(join(root, "missing")),
		).resolves.toEqual([]);
	});

	test("rewrites a Windows interpreter path too", async () => {
		const bin = join(root, "bin");
		writeTree(bin, {
			plain: "#!C:\\Users\\dev\\python\\python.exe\r\nimport sys\r\n",
			quoted: '#!"C:\\Program Files\\Python314\\python.exe"\nimport sys\n',
			"plain-flags":
				"#!C:\\Users\\dev\\python\\python.exe -s\r\nimport sys\r\n",
			"quoted-flags":
				'#!"C:\\Program Files\\Python314\\python.exe" -u\nimport sys\n',
		});
		await expect(rewriteConsoleScripts(bin)).resolves.toEqual([
			"plain",
			"plain-flags",
			"quoted",
			"quoted-flags",
		]);
		expect(readFileSync(join(bin, "quoted"), "utf8")).toBe(
			"#!/usr/bin/python3.14\nimport sys\n",
		);
		expect(readFileSync(join(bin, "quoted-flags"), "utf8")).toBe(
			"#!/usr/bin/python3.14 -u\nimport sys\n",
		);
		// Linux reads a carriage return as part of the interpreter's last argument.
		expect(readFileSync(join(bin, "plain-flags"), "utf8")).toBe(
			"#!/usr/bin/python3.14 -s\nimport sys\r\n",
		);
	});
});

describe("writeConsoleScripts", () => {
	test("skips a script name that would leave bin/", async () => {
		writeTree(root, {
			"evil-1.0.dist-info/entry_points.txt":
				"[console_scripts]\n../outside = evil:main\nok = evil:main\n",
		});
		await expect(writeConsoleScripts(root)).resolves.toEqual(["ok"]);
		expect(existsSync(join(root, "outside"))).toBe(false);
	});

	test("writes every entry point's script from entry_points.txt, for the runtime", async () => {
		writeTree(root, {
			"alembic-1.0.dist-info/entry_points.txt":
				"[console_scripts]\nalembic = alembic.config:main\n\n[alembic.plugins]\nignored = x:y\n",
			"tool-2.0.dist-info/entry_points.txt":
				"[gui_scripts]\ntool-gui = tool.app:App.run [gui]\n",
			"plain-1.0.dist-info/METADATA": "Name: plain\n",
		});
		await expect(writeConsoleScripts(root)).resolves.toEqual([
			"alembic",
			"tool-gui",
		]);
		const alembic = join(root, "bin/alembic");
		expect(readFileSync(alembic, "utf8")).toBe(
			[
				"#!/usr/bin/python3.14",
				"# -*- coding: utf-8 -*-",
				"import sys",
				"from alembic.config import main",
				'if __name__ == "__main__":',
				'    if sys.argv[0].endswith("-script.pyw"):',
				"        sys.argv[0] = sys.argv[0][:-11]",
				'    elif sys.argv[0].endswith(".exe"):',
				"        sys.argv[0] = sys.argv[0][:-4]",
				"    sys.exit(main())",
				"",
			].join("\n"),
		);
		expect(statSync(alembic).mode & 0o777).toBe(0o755);
		expect(readFileSync(join(root, "bin/tool-gui"), "utf8")).toContain(
			"from tool.app import App\nif",
		);
		expect(readFileSync(join(root, "bin/tool-gui"), "utf8")).toContain(
			"sys.exit(App.run())",
		);
	});

	test("replaces what uv wrote on Windows: .exe launchers, and a Scripts directory", async () => {
		writeTree(root, {
			"alembic-1.0.dist-info/entry_points.txt":
				"[console_scripts]\nalembic = alembic.config:main\n",
			"Scripts/alembic.exe": "MZ launcher",
			"Scripts/alembic-script.py": "launcher half",
			"Scripts/helper.sh": "#!/bin/sh\necho data script\n",
			"bin/other.exe": "MZ",
		});
		await writeConsoleScripts(root);
		expect(existsSync(join(root, "Scripts"))).toBe(false);
		expect(readdirSync(join(root, "bin")).sort()).toEqual([
			"alembic",
			"helper.sh",
			"other.exe",
		]);
		expect(readFileSync(join(root, "bin/helper.sh"), "utf8")).toBe(
			"#!/bin/sh\necho data script\n",
		);
	});

	test("reads entry points the way the spec writes them", () => {
		expect(
			consoleScripts(
				"# comment\r\n[console_scripts]\r\n  my-tool=pkg.cli:main\r\nspaced = pkg.cli : run\r\nbroken = no_attr\r\n[other]\r\nx = y:z\r\n",
			),
		).toEqual([
			{ name: "my-tool", module: "pkg.cli", attr: "main" },
			{ name: "spaced", module: "pkg.cli", attr: "run" },
		]);
	});
});

describe("spellings", () => {
	test("a POSIX path is written one way", () => {
		expect(spellings("/home/dev/api")).toEqual(["/home/dev/api"]);
	});

	test("a Windows path also with forward slashes and either drive-letter case", () => {
		expect(new Set(spellings("C:\\Users\\dev\\api"))).toEqual(
			new Set([
				"C:\\Users\\dev\\api",
				"c:\\Users\\dev\\api",
				"C:/Users/dev/api",
				"c:/Users/dev/api",
			]),
		);
	});
});

describe("removeLocalPathRecords and assertNoBuildMachinePaths", () => {
	test("drops records of local installs and keeps the others", async () => {
		const site = join(root, "site");
		distInfo(site, "shared", "0.1.0", ["py3-none-any"], {
			"direct_url.json": JSON.stringify({
				url: `file://${root}/libs/shared`,
				dir_info: {},
			}),
		});
		distInfo(site, "fromgit", "1.0", ["py3-none-any"], {
			"direct_url.json": JSON.stringify({
				url: "https://github.com/example/fromgit",
			}),
		});
		await removeLocalPathRecords(site);
		expect(
			existsSync(join(site, "shared-0.1.0.dist-info/direct_url.json")),
		).toBe(false);
		expect(
			existsSync(join(site, "fromgit-1.0.dist-info/direct_url.json")),
		).toBe(true);
		await expect(
			assertNoBuildMachinePaths("api", site, [root]),
		).resolves.toBeUndefined();
	});

	test("finds a Windows path written with forward slashes", async () => {
		const site = join(root, "site");
		writeTree(site, {
			"tool-1.0.dist-info/direct_url.json":
				'{"url": "file:///c:/Users/dev/api/libs/tool"}',
		});
		const message = await failure(
			assertNoBuildMachinePaths("api", site, ["C:\\Users\\dev\\api"]),
		);
		expect(message).toContain("contains c:/Users/dev/api");
	});

	test("only counts a whole path, not one that starts a longer name", async () => {
		const site = join(root, "site");
		distInfo(site, "pydantic", "2.0", ["py3-none-any"], {
			RECORD: "pydantic/root_model.py,sha256=x,1\nfastapi/applications.py,sha256=x,1\n",
		});
		await expect(
			assertNoBuildMachinePaths("api", site, ["/root", "/app"]),
		).resolves.toBeUndefined();
		writeTree(site, { "bin/tool": "#!/root/.venv/bin/python\n" });
		const message = await failure(
			assertNoBuildMachinePaths("api", site, ["/root", "/app"]),
		);
		expect(message).toContain("  bin/tool contains /root");
	});

	test("doesn't read a compiled program in bin/ as a script", async () => {
		const site = join(root, "site");
		writeTree(site, {
			"bin/ruff":
				"\u007fELF\u0000panicked at /root/.cargo/registry/src/x.rs\u0000",
		});
		await expect(
			assertNoBuildMachinePaths("api", site, ["/root"]),
		).resolves.toBeUndefined();
	});

	test("a project at the runtime's own mount point isn't a leak", async () => {
		const site = join(root, "site");
		writeTree(site, { "app.pth": "/opt/function/src\n" });
		await expect(
			assertNoBuildMachinePaths("api", site, ["/opt/function", "/opt"]),
		).resolves.toBeUndefined();
	});

	test("fails naming the file and the path it still holds", async () => {
		const site = join(root, "site");
		writeTree(site, {
			"bin/tool": `#!${root}/python\n`,
			"leftover.pth": `${root}/libs/shared\n`,
		});
		const message = await failure(
			assertNoBuildMachinePaths("api", site, [root]),
		);
		expect(message).toContain("still refer to paths on this machine");
		expect(message).toContain(`  bin/tool contains ${root}`);
		expect(message).toContain(`  leftover.pth contains ${root}`);
	});
});

const uv = findTestUv();

describe.skipIf(uv === undefined)(
	`installDependencies ${uv ? "" : UV_SKIP_REASON}`,
	() => {
		let wheels: string;
		let env: NodeJS.ProcessEnv;
		beforeEach(() => {
			wheels = join(root, "wheels");
			env = offlineUvEnv(wheels, join(root, "uv-cache"));
			writeWheel(wheels, { name: "purelib", version: "1.0" });
			writeWheel(wheels, {
				name: "nativelib",
				version: "2.0",
				tag: "cp314-cp314-manylinux_2_17_aarch64",
				files: {
					"nativelib/__init__.py": "",
					"nativelib/_ext.so": "\u007fELF",
				},
			});
			writeWheel(wheels, {
				name: "toolbox",
				version: "3.0",
				entryPoints: "[console_scripts]\ntoolbox = toolbox:main\n",
				files: { "toolbox/__init__.py": "def main(): pass\n" },
			});
		});

		const lock = (dir: string) => {
			const result = spawnSync(uv ?? "uv", ["lock"], {
				cwd: dir,
				env,
				encoding: "utf8",
			});
			expect(result.stderr).not.toMatch(/^error/m);
			expect(result.status).toBe(0);
		};

		const install = (
			project: string,
			target = join(root, "bundle/.neon/site-packages"),
		) =>
			installDependencies({
				slug: "api",
				uv: uv ?? "uv",
				project,
				target,
				env,
			});

		const pyproject = (name: string, deps: string[], extra = "") =>
			`[project]\nname = "${name}"\nversion = "0.1.0"\nrequires-python = ">=3.14"\ndependencies = [${deps.map((dep) => `"${dep}"`).join(", ")}]\n${extra}`;

		const UV_BUILD =
			'[build-system]\nrequires = ["uv_build>=0.9,<1"]\nbuild-backend = "uv_build"\n';

		test("installs a project's locked dependencies", async () => {
			const project = join(root, "api");
			writeTree(project, {
				"pyproject.toml": pyproject("api", [
					"purelib",
					"nativelib",
					"toolbox",
				]),
				"main.py": "app = 1\n",
			});
			lock(project);
			const target = join(root, "bundle/.neon/site-packages");
			const result = await install(project, target);
			expect(result.name).toBe("api");
			expect(result.workspaceRoot).toBe(project);
			expect(result.packaged).toBeUndefined();
			expect(
				result.distributions.map(
					({ name, version }) => `${name}==${version}`,
				),
			).toEqual(["nativelib==2.0", "purelib==1.0", "toolbox==3.0"]);
			expect(existsSync(join(target, "nativelib/_ext.so"))).toBe(true);
			// The project's own code isn't installed: it ships as the copied source.
			expect(existsSync(join(target, "main.py"))).toBe(false);
			expect(
				readFileSync(join(target, "bin/toolbox"), "utf8").split(
					"\n",
				)[0],
			).toBe("#!/usr/bin/python3.14");
		}, 120_000);

		test("fails with uv's error when uv.lock is out of date", async () => {
			const project = join(root, "api");
			writeTree(project, {
				"pyproject.toml": pyproject("api", ["purelib"]),
			});
			lock(project);
			writeTree(project, {
				"pyproject.toml": pyproject("api", ["purelib", "toolbox"]),
			});
			const message = await failure(install(project));
			expect(message).toContain('Function "api": `uv export');
			expect(message).toContain(
				"The lockfile at `uv.lock` needs to be updated, but `--locked` was provided.",
			);
			expect(message).not.toContain("Using CPython");
			expect(message).not.toContain("#dependencies-with-compiled-code");
		}, 120_000);

		test("installs workspace and path dependencies as real packages", async () => {
			writeTree(root, {
				"repo/pyproject.toml":
					'[project]\nname = "repo"\nversion = "0"\nrequires-python = ">=3.14"\n[tool.uv]\npackage = false\n[tool.uv.workspace]\nmembers = ["functions/*", "libs/*"]\n',
				"repo/functions/api/pyproject.toml": pyproject(
					"api",
					["shared", "purelib"],
					"[tool.uv.sources]\nshared = { workspace = true }\n",
				),
				"repo/functions/api/main.py": "from shared import X\napp = X\n",
				"repo/libs/shared/pyproject.toml":
					pyproject("shared", []) + UV_BUILD,
				"repo/libs/shared/src/shared/__init__.py": "X = 1\n",
			});
			lock(join(root, "repo"));
			const target = join(root, "bundle/.neon/site-packages");
			const result = await install(
				join(root, "repo/functions/api"),
				target,
			);
			expect(result.workspaceRoot).toBe(join(root, "repo"));
			expect(result.distributions.map(({ name }) => name)).toEqual([
				"purelib",
				"shared",
			]);
			expect(
				readFileSync(join(target, "shared/__init__.py"), "utf8"),
			).toBe("X = 1\n");
			// No editable install, and no record of where it was built from.
			expect(
				readdirSync(target).filter((name) => name.endsWith(".pth")),
			).toEqual([]);
			expect(
				existsSync(
					join(target, "shared-0.1.0.dist-info/direct_url.json"),
				),
			).toBe(false);
		}, 120_000);

		test("installs a packaged project's metadata, scripts and a .pth for its source root", async () => {
			const project = join(root, "pkgfn");
			writeTree(project, {
				"pyproject.toml": `${pyproject("pkgfn", ["purelib"], '[project.scripts]\npkgfn-cli = "pkgfn:cli"\n')}${UV_BUILD}`,
				"src/pkgfn/__init__.py": "def cli(): pass\napp = 1\n",
				"src/pkgfn/templates/index.html": "<p>",
			});
			lock(project);
			const target = join(root, "bundle/.neon/site-packages");
			const result = await install(project, target);
			expect(result.packaged).toEqual({
				pth: join(target, "pkgfn.pth"),
				sourceRoot: "/opt/function/src",
			});
			expect(readFileSync(join(target, "pkgfn.pth"), "utf8")).toBe(
				"/opt/function/src\n",
			);
			expect(
				existsSync(join(target, "pkgfn-0.1.0.dist-info/METADATA")),
			).toBe(true);
			expect(
				existsSync(
					join(target, "pkgfn-0.1.0.dist-info/entry_points.txt"),
				),
			).toBe(true);
			// The code runs from the copied source, so the wheel's copy isn't installed.
			expect(existsSync(join(target, "pkgfn"))).toBe(false);
			expect(
				readFileSync(join(target, "bin/pkgfn-cli"), "utf8").split(
					"\n",
				)[0],
			).toBe("#!/usr/bin/python3.14");
		}, 120_000);

		test("a flat packaged project's .pth names the function's directory", async () => {
			const project = join(root, "flat");
			writeTree(project, {
				"pyproject.toml": `${pyproject("flat", [])}${UV_BUILD}[tool.uv.build-backend]\nmodule-root = ""\n`,
				"flat/__init__.py": "app = 1\n",
			});
			lock(project);
			const result = await install(project);
			expect(result.packaged?.sourceRoot).toBe("/opt/function");
		}, 120_000);

		test("a package with no Linux arm64 wheel fails with uv's error and a replacement", async () => {
			writeWheel(wheels, {
				name: "psycopg2",
				version: "2.9.0",
				tag: "cp314-cp314-macosx_15_0_arm64",
			});
			const project = join(root, "api");
			writeTree(project, {
				"pyproject.toml": pyproject("api", ["psycopg2"]),
			});
			lock(project);
			const message = await failure(install(project));
			expect(message).toContain(
				"installing its dependencies for Linux arm64 and Python 3.14 failed",
			);
			expect(message).toContain(
				"has no wheels with a matching platform tag",
			);
			expect(message).toContain(
				"psycopg2 can't be built for Linux arm64 here. Use psycopg (which uses the runtime's libpq) or psycopg2-binary instead.",
			);
			expect(message).not.toContain("uv add --no-sync");
			expect(message).toContain(
				"https://neon.com/docs/compute/functions/python#dependencies-with-compiled-code",
			);
		}, 120_000);
	},
);
