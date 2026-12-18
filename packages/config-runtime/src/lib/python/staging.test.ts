import { execFileSync } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { stageSource } from "./staging.js";
import { failure, writeTree } from "./test-utils.js";

let root: string;
let out: string;
let globalConfig: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "neon-stage-src-"));
	out = join(mkdtempSync(join(tmpdir(), "neon-stage-out-")), "copy");
	// Keep the developer's own git configuration (global excludes, hooks) out of the tests.
	globalConfig = join(dirname(out), "gitconfig");
	writeFileSync(globalConfig, "");
	vi.stubEnv("GIT_CONFIG_GLOBAL", globalConfig);
	vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
});
afterEach(() => {
	rmSync(root, { recursive: true, force: true });
	rmSync(dirname(out), { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
	execFileSync("git", args, { cwd, stdio: "pipe" }).toString();

const initRepo = (dir: string) => {
	mkdirSync(dir, { recursive: true });
	git(dir, "init", "-q");
	git(dir, "config", "user.email", "test@example.com");
	git(dir, "config", "user.name", "test");
};

/** Every file under `dir`, relative, sorted. */
const listFiles = (dir: string): string[] => {
	const found: string[] = [];
	const walk = (current: string) => {
		for (const entry of readdirSync(current, { withFileTypes: true })) {
			const path = join(current, entry.name);
			if (entry.isDirectory()) walk(path);
			else found.push(relative(dir, path).split("\\").join("/"));
		}
	};
	walk(dir);
	return found.sort();
};

const stage = (
	source: string,
	extra: Partial<Parameters<typeof stageSource>[0]> = {},
) => stageSource({ slug: "api", source, destination: out, ...extra });

describe("stageSource outside a git work tree", () => {
	test("copies everything except the fixed exclusions", async () => {
		writeTree(root, {
			"main.py": "app = 1\n",
			"pyproject.toml": "",
			"templates/index.html": "<p>",
			".python-version": "3.14\n",
			".env": "SECRET=1",
			".env.local": "SECRET=2",
			"pkg/.env.production": "SECRET=3",
			".venv/lib/x.py": "",
			"venv/pyvenv.cfg": "home = /usr/bin\n",
			"venv/lib/site.py": "",
			"__pycache__/main.cpython-314.pyc": "",
			"pkg/__pycache__/mod.pyc": "",
			"pkg/mod.py": "",
			"web/node_modules/left-pad/index.js": "",
			"neon.ts": "export default {}",
			".neon": "{}",
			"docs/neon.ts": "kept: not the config",
		});
		const { files } = await stage(root);
		const expected = [
			".python-version",
			"docs/neon.ts",
			"main.py",
			"pkg/mod.py",
			"pyproject.toml",
			"templates/index.html",
		];
		expect(files).toEqual(expected);
		expect(listFiles(out)).toEqual(expected);
		expect(readFileSync(join(out, "main.py"), "utf8")).toBe("app = 1\n");
	});

	test("never writes to the source directory", async () => {
		writeTree(root, {
			"main.py": "",
			"a/b/c.txt": "x",
			"link-target.txt": "t",
		});
		symlinkSync("link-target.txt", join(root, "link.txt"));
		const before = listFiles(root).map((file) => [
			file,
			statSync(join(root, file)).mtimeMs,
		]);
		await stage(root);
		const after = listFiles(root).map((file) => [
			file,
			statSync(join(root, file)).mtimeMs,
		]);
		expect(after).toEqual(before);
	});

	test("keeps the executable bit", async () => {
		writeTree(root, { "bin/run.sh": "#!/bin/sh\n", "data.txt": "" });
		chmodSync(join(root, "bin/run.sh"), 0o755);
		chmodSync(join(root, "data.txt"), 0o644);
		await stage(root);
		expect(statSync(join(out, "bin/run.sh")).mode & 0o777).toBe(0o755);
		expect(statSync(join(out, "data.txt")).mode & 0o777).toBe(0o644);
	});

	test("leaves out extra files the caller names", async () => {
		writeTree(root, { "main.py": "", "ctx/.neon-context": "{}" });
		const { files } = await stage(root, {
			exclude: [join(root, "ctx/.neon-context")],
		});
		expect(files).toEqual(["main.py"]);
	});

	test("leaves out a named file that is a symlink, and what it points to", async () => {
		writeTree(root, { "main.py": "", "secrets/prod.vars": "KEY=1\n" });
		symlinkSync("secrets/prod.vars", join(root, "active.vars"));
		const { files } = await stage(root, {
			exclude: [join(root, "active.vars")],
		});
		expect(files).toEqual(["main.py"]);
	});

	test("leaves out a named symlink that points outside the source instead of failing", async () => {
		const shared = mkdtempSync(join(tmpdir(), "neon-stage-shared-"));
		try {
			writeTree(shared, { "prod.vars": "KEY=1\n" });
			writeTree(root, { "main.py": "" });
			symlinkSync(join(shared, "prod.vars"), join(root, "prod.vars"));
			const { files } = await stage(root, {
				exclude: [join(root, "prod.vars")],
			});
			expect(files).toEqual(["main.py"]);
		} finally {
			rmSync(shared, { recursive: true, force: true });
		}
	});

	test("leaves out a named file wherever a link reaches it", async () => {
		writeTree(root, {
			"main.py": "",
			"real/prod.vars": "KEY=1\n",
			"real/keep.txt": "",
		});
		symlinkSync("real", join(root, "linked"));
		symlinkSync("real/prod.vars", join(root, "alias.vars"));
		const { files } = await stage(root, {
			exclude: [join(root, "linked/prod.vars")],
		});
		expect(files).toEqual(["linked/keep.txt", "main.py", "real/keep.txt"]);
	});

	test("leaves out every link in a chain to a named file outside the source", async () => {
		const shared = mkdtempSync(join(tmpdir(), "neon-stage-shared-"));
		try {
			writeTree(shared, { "prod.vars": "KEY=1\n" });
			writeTree(root, { "main.py": "" });
			symlinkSync(join(shared, "prod.vars"), join(root, "b.vars"));
			symlinkSync("b.vars", join(root, "a.vars"));
			const { files } = await stage(root, {
				exclude: [join(root, "a.vars")],
			});
			expect(files).toEqual(["main.py"]);
		} finally {
			rmSync(shared, { recursive: true, force: true });
		}
	});
});

describe("stageSource in a git work tree", () => {
	test("excludes deployment records and their aliases but keeps adjacent assets", async () => {
		initRepo(root);
		writeTree(root, {
			"main.py": "",
			"cache/branch/fn-api": "digest",
			"cache-assets/logo.svg": "",
			"indexed/fn-api": "",
		});
		git(root, "add", "indexed/fn-api");
		rmSync(join(root, "indexed"), { recursive: true });
		symlinkSync("cache/branch", join(root, "indexed"));
		symlinkSync("cache/branch/fn-api", join(root, "record"));
		symlinkSync("cache/branch", join(root, "records"));
		const { files } = await stage(root, { exclude: [join(root, "cache")] });
		expect(files).toEqual(["cache-assets/logo.svg", "main.py"]);
	});

	test("leaves out what git ignores, from every ignore source", async () => {
		initRepo(root);
		const globalExcludes = join(dirname(out), "global-excludes");
		writeFileSync(globalExcludes, "*.global-ignored\n");
		writeFileSync(
			globalConfig,
			`[core]\n\texcludesFile = ${globalExcludes}\n`,
		);
		writeTree(root, {
			".gitignore": "dist/\n*.log\n",
			"api/.gitignore": "local.db\n",
			"api/main.py": "",
			"api/debug.log": "",
			"api/local.db": "",
			"api/dist/bundle.js": "",
			"api/notes.excluded": "",
			"api/scratch.global-ignored": "",
			"api/untracked.py": "",
			"api/tracked-but-ignored.log": "",
		});
		writeFileSync(join(root, ".git/info/exclude"), "*.excluded\n");
		git(root, "add", ".gitignore", "api/.gitignore", "api/main.py");
		git(root, "add", "-f", "api/tracked-but-ignored.log");
		const { files } = await stage(join(root, "api"));
		expect(files).toEqual([
			".gitignore",
			"main.py",
			// Tracked files ship even when an ignore rule matches them, as git treats them.
			"tracked-but-ignored.log",
			"untracked.py",
		]);
	});

	test("applies the fixed exclusions even to tracked files", async () => {
		initRepo(root);
		writeTree(root, {
			"main.py": "",
			".env": "",
			"__pycache__/x.pyc": "",
			"neon.ts": "",
			".neon/project.json": "",
			"lib/.neon/kept.json": "",
		});
		git(root, "add", "-A");
		const { files } = await stage(root);
		// git lists `.neon/project.json` as one path; the root `.neon` is still left out.
		expect(files).toEqual(["lib/.neon/kept.json", "main.py"]);
	});

	test("leaves out a .env directory's files, which git lists one by one", async () => {
		initRepo(root);
		writeTree(root, {
			"main.py": "",
			".env/secrets.json": "{}",
			".env.local/key": "",
		});
		const { files } = await stage(root);
		expect(files).toEqual(["main.py"]);
	});

	test("asks git about the source directory even when a hook exported GIT_DIR", async () => {
		initRepo(root);
		writeTree(root, {
			"api/main.py": "",
			"api/ignored.py": "",
			".gitignore": "ignored.py\n",
		});
		// What git exports to a hook it runs from the repository root.
		vi.stubEnv("GIT_DIR", ".git");
		const { files } = await stageSource({
			slug: "api",
			source: join(root, "api"),
			destination: out,
		});
		expect(files).toEqual(["main.py"]);
	});

	test("fails when git ignores the whole source directory", async () => {
		initRepo(root);
		writeTree(root, {
			".gitignore": "generated/\n",
			"generated/api/main.py": "",
		});
		const message = await failure(
			stageSource({
				slug: "api",
				source: join(root, "generated/api"),
				destination: out,
			}),
		);
		expect(message).toContain("nothing in");
		expect(message).toContain("ignored by git");
	});

	test("leaves out a virtual environment whatever its name", async () => {
		initRepo(root);
		writeTree(root, {
			"main.py": "",
			"env/pyvenv.cfg": "home = /usr/bin\n",
			"env/lib/site.py": "",
		});
		const { files } = await stage(root);
		expect(files).toEqual(["main.py"]);
	});

	test("skips files deleted from the work tree but still in the index", async () => {
		initRepo(root);
		writeTree(root, { "main.py": "", "gone.py": "" });
		git(root, "add", "-A");
		rmSync(join(root, "gone.py"));
		const { files } = await stage(root);
		expect(files).toEqual(["main.py"]);
	});

	test("copies a nested repository using its own ignore rules", async () => {
		initRepo(root);
		writeTree(root, { "main.py": "" });
		initRepo(join(root, "vendor/lib"));
		writeTree(root, {
			"vendor/lib/.gitignore": "build/\n",
			"vendor/lib/lib.py": "",
			"vendor/lib/build/out.o": "",
		});
		const { files } = await stage(root);
		expect(files).toEqual([
			"main.py",
			"vendor/lib/.gitignore",
			"vendor/lib/lib.py",
		]);
	});

	test("fails when the source is in a repository but git can't be run", async () => {
		initRepo(root);
		writeTree(root, { "main.py": "" });
		const message = await failure(
			stage(root, { git: join(root, "no-such-git") }),
		);
		expect(message).toContain("is in a git repository");
		expect(message).toContain("Install git");
	});

	// The stand-in git is a shell script.
	test.skipIf(process.platform === "win32")(
		"fails, rather than copying everything, when git can't read the repository",
		async () => {
			initRepo(root);
			writeTree(root, { "main.py": "", ".gitignore": "secrets.json\n" });
			writeTree(root, { "secrets.json": "{}" });
			// What git does in a checkout owned by another user.
			const failingGit = join(dirname(out), "git");
			writeFileSync(
				failingGit,
				'#!/bin/sh\necho "fatal: detected dubious ownership in repository" >&2\nexit 128\n',
			);
			chmodSync(failingGit, 0o755);
			const message = await failure(stage(root, { git: failingGit }));
			expect(message).toContain("its ignore rules can't be read");
			expect(message).toContain("detected dubious ownership");
		},
	);
});

describe("stageSource symlinks", () => {
	test("copies a symlink to a file inside the source as that file", async () => {
		writeTree(root, { "real/config.toml": "x = 1\n", "main.py": "" });
		symlinkSync("real/config.toml", join(root, "config.toml"));
		await stage(root);
		const copied = join(out, "config.toml");
		expect(statSync(copied).isFile()).toBe(true);
		expect(readFileSync(copied, "utf8")).toBe("x = 1\n");
	});

	test("copies a symlink to a directory inside the source as that directory", async () => {
		initRepo(root);
		writeTree(root, {
			".gitignore": "build/\n",
			"build/static/app.css": "body{}",
			"main.py": "",
		});
		// The real location is ignored, but the link asks for it.
		symlinkSync("build/static", join(root, "static"));
		const { files } = await stage(root);
		expect(files).toEqual([".gitignore", "main.py", "static/app.css"]);
	});

	test("fails on a symlink that points outside the source, naming it", async () => {
		const outside = mkdtempSync(join(tmpdir(), "neon-stage-outside-"));
		try {
			writeTree(outside, { "shared.py": "" });
			writeTree(root, { "main.py": "" });
			symlinkSync(join(outside, "shared.py"), join(root, "shared.py"));
			const message = await failure(stage(root));
			expect(message).toContain("the symlink shared.py points outside");
			expect(message).toContain(join(outside, "shared.py"));
		} finally {
			rmSync(outside, { recursive: true, force: true });
		}
	});

	test("fails on a symlink that doesn't resolve", async () => {
		writeTree(root, { "main.py": "" });
		symlinkSync("missing.py", join(root, "broken.py"));
		const message = await failure(stage(root));
		expect(message).toContain("the symlink broken.py doesn't resolve");
	});

	test("fails on a symlink that loops back to a directory containing it", async () => {
		writeTree(root, { "pkg/mod.py": "" });
		symlinkSync("..", join(root, "pkg/up"));
		const message = await failure(stage(root));
		expect(message).toContain("pkg/up");
		expect(message).toContain("would never end");
	});

	test("follows a source directory that is itself a symlink", async () => {
		writeTree(root, { "real/main.py": "" });
		symlinkSync("real", join(root, "api"));
		const { files } = await stage(join(root, "api"));
		expect(files).toEqual(["main.py"]);
	});
});

describe("stageSource destination", () => {
	test("refuses a destination inside the source", async () => {
		writeTree(root, { "main.py": "" });
		const message = await failure(
			stageSource({
				slug: "api",
				source: root,
				destination: join(root, "build"),
			}),
		);
		expect(message).toContain("is inside the source directory");
	});

	test("refuses a destination that isn't empty", async () => {
		writeTree(root, { "main.py": "" });
		writeTree(out, { "left-over": "" });
		const message = await failure(stage(root));
		expect(message).toContain("isn't empty");
	});

	test("refuses a source that isn't a directory", async () => {
		writeTree(root, { "main.py": "" });
		const message = await failure(stage(join(root, "main.py")));
		expect(message).toContain("isn't a directory");
	});
});
