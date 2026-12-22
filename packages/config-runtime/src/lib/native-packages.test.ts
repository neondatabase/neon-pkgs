import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
	assertZipWithinLimits,
	DEFAULT_ARCHIVE_LIMITS,
	enforceLimits,
	type NativeTraceDeps,
	RUNTIME_TARGET,
	RUNTIME_TARGET_LABEL,
	traceNativePackages,
} from "./native-packages.js";
import { PYTHON_BUNDLE_LIMITS } from "./python/bundle.js";

/**
 * These cases shell out to `npm` and reach a registry. They run by default rather than
 * behind an opt-in flag: the whole feature is "install the right binary for a platform this
 * machine is not", and a suite that stubs the install cannot tell whether that works.
 *
 * The protected runners have no public egress, but CI's `prepare` action writes an `~/.npmrc`
 * pointing at the Databricks JFrog mirror before anything installs, and a spawned `npm`
 * reads it — so these reach the mirror the same way `pnpm install` does.
 */
const liveTest = test;

/** A 64-byte ELF file claiming the given `e_machine`. */
function elfHeader(machine: number): Uint8Array {
	const buf = Buffer.alloc(64);
	buf.write("\x7fELF", 0, "binary");
	buf[4] = 2; // 64-bit
	buf[5] = 1; // little-endian
	buf.writeUInt16LE(machine, 18);
	return new Uint8Array(buf);
}

const AARCH64 = 0xb7;
const X86_64 = 0x3e;

let dir: string;

/**
 * Record a package as installed in the *user's* project. Staging pins to the version resolved
 * there and refuses to guess, so a fixture that stages a package must also be a project that
 * depends on it — which is the real precondition, not test scaffolding.
 */
const userHasPackage = (name: string, version = "1.0.0"): void => {
	writeFileSync(
		join(
			mkdirp(join(dir, "node_modules", ...name.split("/"))),
			"package.json",
		),
		JSON.stringify({ name, version }),
	);
};

beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), "neon-native-"));
	for (const name of [
		"plain-pkg",
		"bin-pkg",
		"broken-native",
		"probing-pkg",
		"parent-pkg",
		"dual",
		"subpath-pkg",
		"host-arch-dep",
		"npm-missing-pkg",
	]) {
		userHasPackage(name);
	}
	// Real versions, so the staging install reaches npm rather than being refused here.
	userHasPackage("@img/sharp-win32-x64", "0.35.3");
	userHasPackage("sharp", "0.35.3");
});
afterAll(() => {
	rmSync(dir, { recursive: true, force: true });
});

describe("runtime target", () => {
	// The triple that decides which prebuilt binaries are installed. Wrong values here ship
	// binaries that cannot load, so they are asserted rather than left implicit.
	test("is linux-arm64 with glibc", () => {
		expect(RUNTIME_TARGET).toEqual({
			cpu: "arm64",
			os: "linux",
			libc: "glibc",
		});
		expect(RUNTIME_TARGET_LABEL).toBe("linux-arm64 (glibc)");
	});
});

describe("DEFAULT_ARCHIVE_LIMITS", () => {
	const MiB = 1024 ** 2;

	test("Node and Python match the SDK's FunctionDeployRequest.zip contract", () => {
		// The API publishes these limits in prose, not as schema constraints.
		const spec = JSON.parse(
			readFileSync(
				new URL("../../../sdk/spec/neon-openapi.json", import.meta.url),
				"utf8",
			),
		);
		const contract =
			spec.components.schemas.FunctionDeployRequest.properties.zip.description.replace(
				/\s+/g,
				" ",
			);
		const { maxZipBytes, maxTotalBytes, maxEntries } =
			DEFAULT_ARCHIVE_LIMITS;
		const extracted = `${maxTotalBytes / (1024 * MiB)} GiB`;
		expect(contract).toContain(
			`limited to ${maxZipBytes / MiB} MiB compressed and ${extracted} extracted, with at most ${maxEntries.toLocaleString("en-US")} entries`,
		);
		expect(contract).toContain(
			`A single file may be as large as the whole ${extracted}.`,
		);
		expect(PYTHON_BUNDLE_LIMITS).toEqual(DEFAULT_ARCHIVE_LIMITS);
	});

	test("accepts a large prebuilt archive and a single large executable", () => {
		// Only lengths matter to validation. Reuse views rather than compressing hundreds of MiB.
		const binary = new Uint8Array(194 * MiB);
		const entries = {
			"index.mjs": binary.subarray(0, MiB),
			"assets.bin": binary.subarray(0, 79 * MiB),
		};
		enforceLimits("app", entries);
		assertZipWithinLimits("app", binary.subarray(0, 70 * MiB), entries);
		enforceLimits("app", { "bin/tool": binary });
	});

	test("allows one file to use the full extracted budget, but not one byte more", () => {
		const limits = { ...DEFAULT_ARCHIVE_LIMITS, maxTotalBytes: 1024 };
		const entries = { "file.bin": new Uint8Array(1024) };
		enforceLimits("app", entries, limits);
		expect(() =>
			enforceLimits(
				"app",
				{ ...entries, extra: new Uint8Array(1) },
				limits,
			),
		).toThrow(/uncompressed; the limit is/);
	});
});

describe("assertZipWithinLimits", () => {
	test("accepts an archive at the limit", () => {
		const zip = new Uint8Array(1024);
		expect(() =>
			assertZipWithinLimits(
				"fn1",
				zip,
				{ "index.mjs": zip },
				{
					maxZipBytes: 1024,
					maxTotalBytes: 1024,
					maxEntries: 10,
				},
			),
		).not.toThrow();
	});

	test("names the largest contributors when over the limit", () => {
		const entries = {
			"index.mjs": new Uint8Array(10),
			"node_modules/big/lib/thing.so.1": new Uint8Array(4096),
			"node_modules/small/index.js": new Uint8Array(100),
		};
		const zip = new Uint8Array(5000);
		const error = (() => {
			try {
				assertZipWithinLimits("fn1", zip, entries, {
					maxZipBytes: 1024,
					maxTotalBytes: 1 << 30,
					maxEntries: 100,
				});
			} catch (e) {
				return e as Error;
			}
			throw new Error("expected a rejection");
		})();

		expect(error.message).toContain("the limit is 0.0 MiB");
		// Largest first, so the message points at what to remove.
		expect(error.message).toContain("node_modules/big/lib/thing.so.1");
		expect(error.message.indexOf("node_modules/big")).toBeLessThan(
			error.message.indexOf("node_modules/small"),
		);
	});

	// The caller is expected to pass the build service's limits rather than rely on a default
	// baked in here, so a change on the service side is one argument, not a code edit.
	test("honours caller-supplied limits", () => {
		const zip = new Uint8Array(2048);
		expect(() =>
			assertZipWithinLimits(
				"fn1",
				zip,
				{ "index.mjs": zip },
				{
					maxZipBytes: 4096,
					maxTotalBytes: 1 << 30,
					maxEntries: 10,
				},
			),
		).not.toThrow();
	});
});

describe("traceNativePackages", () => {
	// The real installer, with an empty PATH so `npm` cannot be found. The packaged CLI ships
	// without npm inside it, so this is a reachable state and the message has to say what to
	// do about it rather than surfacing a bare ENOENT.
	test("reports an actionable error when npm is not on PATH", async () => {
		const path = process.env.PATH;
		process.env.PATH = join(dir, "empty-path");
		try {
			await expect(
				traceNativePackages({
					slug: "fn1",
					packages: ["sharp"],
					projectDir: dir,
				}),
			).rejects.toThrow(/requires "npm" on PATH/);
		} finally {
			process.env.PATH = path;
		}
	});

	test("pins the version resolved in the user's own project", async () => {
		// A package installed locally, standing in for the user's dependency tree.
		const pkg = join(dir, "node_modules", "local-dep");
		writeFileSync(
			join(mkdirp(pkg), "package.json"),
			JSON.stringify({ name: "local-dep", version: "2.3.4" }),
		);

		let requested: string[] = [];
		await traceNativePackages({
			slug: "fn1",
			packages: ["local-dep"],
			projectDir: dir,
			deps: {
				install: async (cwd, specs) => {
					requested = specs;
					writeFileSync(
						join(
							mkdirp(join(cwd, "node_modules", "local-dep")),
							"package.json",
						),
						JSON.stringify({ name: "local-dep", version: "2.3.4" }),
					);
				},
				trace: async () => ({
					files: ["node_modules/local-dep/package.json"],
				}),
			},
		});

		// The user's resolution, not the registry's latest — so the deploy stages the version
		// they tested against without reading the binaries beside it.
		expect(requested).toEqual(["local-dep@2.3.4"]);
	});

	/**
	 * The shape that broke this in practice. `sharp` publishes `exports: { "." : … }` with no
	 * `./package.json`, so a `require.resolve("sharp/package.json")` lookup throws
	 * `ERR_PACKAGE_PATH_NOT_EXPORTED` even though the package is installed — and the deploy
	 * silently staged the registry's latest instead of the user's version. Reading the
	 * manifest off disk is what makes the canonical package work.
	 */
	test("pins a package whose exports map hides its package.json", async () => {
		const pkg = join(dir, "node_modules", "exports-only");
		writeFileSync(
			join(mkdirp(pkg), "package.json"),
			JSON.stringify({
				name: "exports-only",
				version: "0.35.3",
				exports: { ".": "./index.js" },
			}),
		);

		let requested: string[] = [];
		await traceNativePackages({
			slug: "fn1",
			packages: ["exports-only"],
			projectDir: dir,
			deps: {
				install: async (cwd, specs) => {
					requested = specs;
					writeFileSync(
						join(
							mkdirp(join(cwd, "node_modules", "exports-only")),
							"package.json",
						),
						JSON.stringify({
							name: "exports-only",
							version: "0.35.3",
						}),
					);
				},
				trace: async () => ({
					files: ["node_modules/exports-only/package.json"],
				}),
			},
		});

		expect(requested).toEqual(["exports-only@0.35.3"]);
	});

	/**
	 * A package may export only a subpath — `exports: { "./native": … }` with no `.` — in
	 * which case importing the root throws `ERR_PACKAGE_PATH_NOT_EXPORTED` and the trace
	 * finds nothing. The whole package is still what gets installed.
	 */
	test("installs the package root but traces the specifier as authored", async () => {
		let requested: string[] = [];
		let traceEntry = "";

		await traceNativePackages({
			slug: "fn1",
			packages: ["subpath-pkg/native"],
			projectDir: dir,
			deps: {
				install: async (cwd, specs) => {
					requested = specs;
					writeFileSync(
						join(
							mkdirp(join(cwd, "node_modules", "subpath-pkg")),
							"package.json",
						),
						JSON.stringify({
							name: "subpath-pkg",
							version: "1.0.0",
						}),
					);
				},
				trace: async (base, entry) => {
					traceEntry = readFileSync(join(base, entry), "utf8");
					return { files: ["node_modules/subpath-pkg/package.json"] };
				},
			},
		});

		// npm is given the package; the trace entry imports what the user wrote.
		expect(requested).toEqual(["subpath-pkg@1.0.0"]);
		expect(traceEntry).toContain('import "subpath-pkg/native";');
	});

	test("installs a package once when named both bare and through a subpath", async () => {
		let requested: string[] = [];
		await traceNativePackages({
			slug: "fn1",
			packages: ["dual", "dual/sub"],
			projectDir: dir,
			deps: {
				install: async (cwd, specs) => {
					requested = specs;
					writeFileSync(
						join(
							mkdirp(join(cwd, "node_modules", "dual")),
							"package.json",
						),
						JSON.stringify({ name: "dual", version: "1.0.0" }),
					);
				},
				trace: async () => ({
					files: ["node_modules/dual/package.json"],
				}),
			},
		});
		expect(requested).toEqual(["dual@1.0.0"]);
	});

	// The variant filter matches package directory names. A substring test over the whole
	// path also deletes an ordinary file that happens to be named like a variant, which
	// would drop a needed file from the archive and fail at invoke.
	test("keeps a normal file whose name merely contains musl", async () => {
		const names = await traceNativePackages({
			slug: "fn1",
			packages: ["plain-pkg"],
			projectDir: dir,
			deps: {
				install: async (cwd) => {
					const pkg = mkdirp(join(cwd, "node_modules", "plain-pkg"));
					writeFileSync(
						join(pkg, "package.json"),
						JSON.stringify({ name: "plain-pkg", version: "1.0.0" }),
					);
					writeFileSync(
						join(mkdirp(join(pkg, "lib")), "musl-helper.js"),
						"module.exports = 1;",
					);
					const musl = mkdirp(
						join(cwd, "node_modules", "thing-musl-arm64"),
					);
					writeFileSync(
						join(musl, "package.json"),
						JSON.stringify({
							name: "thing-musl-arm64",
							version: "1.0.0",
							libc: ["musl"],
						}),
					);
					writeFileSync(
						join(musl, "index.js"),
						"module.exports = 2;",
					);
				},
				trace: async () => ({
					files: [
						"node_modules/plain-pkg/package.json",
						"node_modules/plain-pkg/lib/musl-helper.js",
						"node_modules/thing-musl-arm64/index.js",
					],
				}),
			},
		}).then((r) => Object.keys(r.entries));

		expect(names).toContain("node_modules/plain-pkg/lib/musl-helper.js");
		// The actual musl variant package is still dropped.
		expect(names).not.toContain("node_modules/thing-musl-arm64/index.js");
	});

	/**
	 * The check that stops the whole point of this feature being defeated. A binary built for
	 * the developer's machine deploys fine and then fails to `dlopen` at invoke, so a
	 * non-AArch64 file has to be refused before it is archived.
	 */
	const stagingWith = (
		files: Record<string, Uint8Array | string>,
	): Partial<NativeTraceDeps> => ({
		install: async (cwd) => {
			writeFileSync(
				join(
					mkdirp(join(cwd, "node_modules", "bin-pkg")),
					"package.json",
				),
				JSON.stringify({ name: "bin-pkg", version: "1.0.0" }),
			);
			for (const [relative, contents] of Object.entries(files)) {
				const target = join(cwd, relative);
				mkdirp(join(target, ".."));
				writeFileSync(
					target,
					typeof contents === "string"
						? contents
						: Buffer.from(contents),
				);
			}
		},
		trace: async () => ({
			files: [
				"node_modules/bin-pkg/package.json",
				...Object.keys(files).filter(
					(f) => f !== "node_modules/bin-pkg/package.json",
				),
			],
		}),
	});

	const stage = (files: Record<string, Uint8Array | string>) =>
		traceNativePackages({
			slug: "fn1",
			packages: ["bin-pkg"],
			projectDir: dir,
			deps: stagingWith(files),
		}).then(
			() => "unexpectedly succeeded",
			(e: unknown) => (e as Error).message,
		);

	test("rejects a binary built for another architecture", async () => {
		const message = await stage({
			"node_modules/bin-pkg/addon.node": elfHeader(X86_64),
		});
		expect(message).toMatch(/built for a different architecture/);
		expect(message).toContain(RUNTIME_TARGET_LABEL);
	});

	test("rejects a binary that is not an ELF at all", async () => {
		// A Mach-O magic number: what a macOS build of the same addon looks like.
		const machO = new Uint8Array(64);
		machO.set([0xcf, 0xfa, 0xed, 0xfe], 0);
		const message = await stage({
			"node_modules/bin-pkg/addon.node": machO,
		});
		expect(message).toMatch(/not a Linux binary/);
	});

	test("rejects a binary too short to carry an ELF header", async () => {
		const message = await stage({
			"node_modules/bin-pkg/addon.node": new Uint8Array(4),
		});
		expect(message).toMatch(/too short to be a valid binary/);
	});

	test("accepts an aarch64 ELF and archives it", async () => {
		const { entries } = await traceNativePackages({
			slug: "fn1",
			packages: ["bin-pkg"],
			projectDir: dir,
			deps: stagingWith({
				"node_modules/bin-pkg/addon.node": elfHeader(AARCH64),
			}),
		});
		expect(Object.keys(entries)).toContain(
			"node_modules/bin-pkg/addon.node",
		);
	});

	// Identified from the manifest rather than the name, the way npm decides what to
	// install, so a package that merely reads as a variant keeps its files.
	test("drops a sibling whose manifest excludes the runtime libc", async () => {
		const { entries } = await traceNativePackages({
			slug: "fn1",
			packages: ["parent-pkg"],
			projectDir: dir,
			deps: {
				install: async (cwd) => {
					const parent = mkdirp(
						join(cwd, "node_modules", "parent-pkg"),
					);
					writeFileSync(
						join(parent, "package.json"),
						JSON.stringify({
							name: "parent-pkg",
							version: "1.0.0",
						}),
					);
					const musl = mkdirp(
						join(cwd, "node_modules", "pkg-linuxmusl-arm64"),
					);
					writeFileSync(
						join(musl, "package.json"),
						JSON.stringify({
							name: "pkg-linuxmusl-arm64",
							version: "1.0.0",
							os: ["linux"],
							cpu: ["arm64"],
							libc: ["musl"],
						}),
					);
					writeFileSync(
						join(musl, "index.js"),
						"module.exports = 1;",
					);
				},
				trace: async () => ({
					files: [
						"node_modules/parent-pkg/package.json",
						"node_modules/pkg-linuxmusl-arm64/package.json",
						"node_modules/pkg-linuxmusl-arm64/index.js",
					],
				}),
			},
		});
		expect(Object.keys(entries)).toEqual([
			"node_modules/parent-pkg/package.json",
		]);
	});

	/**
	 * A relative import the tracer cannot resolve is the one unresolved-dependency case that
	 * proves something: the file is inside a package that *was* installed, it never enters the
	 * trace, so nothing downstream notices and the function fails at invoke.
	 *
	 * Verified against `@vercel/nft` directly: a package doing `require("./missing.node")`
	 * yields exactly `Failed to resolve dependency "./missing.node"` and the file is silently
	 * absent from `fileList`.
	 */
	test("reports a relative import that is not in the staged tree", async () => {
		const { warnings, entries } = await traceNativePackages({
			slug: "fn1",
			packages: ["broken-native"],
			projectDir: dir,
			deps: {
				install: async (cwd) => {
					writeFileSync(
						join(
							mkdirp(join(cwd, "node_modules", "broken-native")),
							"package.json",
						),
						JSON.stringify({
							name: "broken-native",
							version: "1.0.0",
						}),
					);
				},
				trace: async () => ({
					files: ["node_modules/broken-native/package.json"],
					unresolved: ["./missing.node"],
				}),
			},
		});

		// Reported, not fatal: `try { require("./optional.node") } catch {}` is correct code
		// this would otherwise refuse to deploy, and telling the two apart needs control flow
		// the tracer does not expose.
		expect(Object.keys(entries)).toEqual([
			"node_modules/broken-native/package.json",
		]);
		const message = warnings.join("\n");
		expect(message).toContain("./missing.node");
	});

	// The opposite case, and the reason this is classified rather than reported wholesale:
	// a platform-gated package's loader probes every platform's binary by bare specifier, so
	// a correctly staged `sharp` produces a dozen of these and none means anything.
	test("ignores unresolved bare specifiers, which are how a loader probes platforms", async () => {
		const { entries } = await traceNativePackages({
			slug: "fn1",
			packages: ["probing-pkg"],
			projectDir: dir,
			deps: {
				install: async (cwd) => {
					writeFileSync(
						join(
							mkdirp(join(cwd, "node_modules", "probing-pkg")),
							"package.json",
						),
						JSON.stringify({
							name: "probing-pkg",
							version: "1.0.0",
						}),
					);
				},
				trace: async () => ({
					files: ["node_modules/probing-pkg/package.json"],
					unresolved: [
						"@img/sharp-darwin-x64/sharp.node",
						"@img/sharp-linuxmusl-arm64/sharp.node",
						"@img/sharp-libvips-/package",
					],
				}),
			},
		});
		expect(Object.keys(entries)).toEqual([
			"node_modules/probing-pkg/package.json",
		]);
	});

	// Anchoring on the first `node_modules` segment classifies a nested package by its
	// parent's manifest, so an incompatible nested build survives — and an AArch64 musl
	// binary passes the architecture check and then cannot load on glibc.
	test("classifies a nested package by its own manifest, not its parent's", async () => {
		const { entries } = await traceNativePackages({
			slug: "fn1",
			packages: ["parent-pkg"],
			projectDir: dir,
			deps: {
				install: async (cwd) => {
					const parent = mkdirp(
						join(cwd, "node_modules", "parent-pkg"),
					);
					writeFileSync(
						join(parent, "package.json"),
						JSON.stringify({
							name: "parent-pkg",
							version: "1.0.0",
						}),
					);
					const nested = mkdirp(
						join(parent, "node_modules", "child-musl"),
					);
					writeFileSync(
						join(nested, "package.json"),
						JSON.stringify({
							name: "child-musl",
							version: "1.0.0",
							libc: ["musl"],
						}),
					);
					writeFileSync(join(nested, "addon.node"), "\x7fELF");
				},
				trace: async () => ({
					files: [
						"node_modules/parent-pkg/package.json",
						"node_modules/parent-pkg/node_modules/child-musl/package.json",
						"node_modules/parent-pkg/node_modules/child-musl/addon.node",
					],
				}),
			},
		});
		expect(Object.keys(entries)).toEqual([
			"node_modules/parent-pkg/package.json",
		]);
	});

	// The fallback is dropped *because the real build is there*. With no native binary in the
	// tree, a wasm-named package may be the only implementation, so it keeps its files.
	test("keeps a wasm-named package when no native build for the runtime ships", async () => {
		const names = await traceNativePackages({
			slug: "fn1",
			packages: ["parent-pkg"],
			projectDir: dir,
			deps: {
				install: async (cwd) => {
					const parent = mkdirp(
						join(cwd, "node_modules", "parent-pkg"),
					);
					writeFileSync(
						join(parent, "package.json"),
						JSON.stringify({
							name: "parent-pkg",
							version: "1.0.0",
						}),
					);
					const helper = mkdirp(
						join(cwd, "node_modules", "plain-wasm32-helper"),
					);
					writeFileSync(
						join(helper, "package.json"),
						JSON.stringify({
							name: "plain-wasm32-helper",
							version: "1.0.0",
						}),
					);
					writeFileSync(
						join(helper, "index.js"),
						"module.exports = 1;",
					);
				},
				trace: async () => ({
					files: [
						"node_modules/parent-pkg/package.json",
						"node_modules/plain-wasm32-helper/package.json",
						"node_modules/plain-wasm32-helper/index.js",
					],
				}),
			},
		}).then((r) => Object.keys(r.entries));

		expect(names).toContain("node_modules/plain-wasm32-helper/index.js");
	});

	// Reproduces what CI caught: `@img/sharp-wasm32` is not among sharp's own
	// optionalDependencies — it arrives transitively — so a rule keyed on that declaration
	// shipped the fallback. Keyed on "a real build is present" instead.
	test("drops a wasm variant that arrives transitively, alongside a real build", async () => {
		const names = await traceNativePackages({
			slug: "fn1",
			packages: ["parent-pkg"],
			projectDir: dir,
			deps: {
				install: async (cwd) => {
					const parent = mkdirp(
						join(cwd, "node_modules", "parent-pkg"),
					);
					writeFileSync(
						join(parent, "package.json"),
						JSON.stringify({
							name: "parent-pkg",
							version: "1.0.0",
							// Deliberately does NOT name the wasm package, mirroring sharp:
							// it arrives transitively, which is what broke the previous rule.
							optionalDependencies: {
								"@scope/pkg-linux-arm64": "1.0.0",
							},
						}),
					);
					// The real build for the runtime.
					const real = mkdirp(
						join(cwd, "node_modules", "@scope", "pkg-linux-arm64"),
					);
					writeFileSync(
						join(real, "package.json"),
						JSON.stringify({
							name: "@scope/pkg-linux-arm64",
							version: "1.0.0",
							os: ["linux"],
							cpu: ["arm64"],
						}),
					);
					writeFileSync(join(real, "addon.node"), elfHeader(AARCH64));
					// No platform metadata at all, which is what @img/sharp-wasm32 does.
					const wasm = mkdirp(
						join(cwd, "node_modules", "@scope", "pkg-wasm32"),
					);
					writeFileSync(
						join(wasm, "package.json"),
						JSON.stringify({
							name: "@scope/pkg-wasm32",
							version: "1.0.0",
						}),
					);
					writeFileSync(
						join(wasm, "index.js"),
						"module.exports = 1;",
					);
				},
				trace: async () => ({
					files: [
						"node_modules/parent-pkg/package.json",
						"node_modules/@scope/pkg-linux-arm64/package.json",
						"node_modules/@scope/pkg-linux-arm64/addon.node",
						"node_modules/@scope/pkg-wasm32/package.json",
						"node_modules/@scope/pkg-wasm32/index.js",
					],
				}),
			},
		}).then((r) => Object.keys(r.entries));

		expect(names.filter((n) => n.includes("wasm32"))).toEqual([]);
		expect(names).toContain(
			"node_modules/@scope/pkg-linux-arm64/addon.node",
		);
	});

	/**
	 * The reason "a real build is present" is asked per name family rather than once over the
	 * whole tree. A function may stage two unrelated packages — one with a native build, one
	 * where the wasm build is the only implementation — and a single flag over the tree would
	 * delete the second package's only usable code.
	 */
	test("keeps a wasm-only package staged alongside an unrelated native one", async () => {
		const names = await traceNativePackages({
			slug: "fn1",
			packages: ["parent-pkg", "plain-pkg"],
			projectDir: dir,
			deps: {
				install: async (cwd) => {
					for (const root of ["parent-pkg", "plain-pkg"]) {
						writeFileSync(
							join(
								mkdirp(join(cwd, "node_modules", root)),
								"package.json",
							),
							JSON.stringify({ name: root, version: "1.0.0" }),
						);
					}
					// Family one: a real linux-arm64 build.
					const real = mkdirp(
						join(
							cwd,
							"node_modules",
							"@scope",
							"parent-pkg-linux-arm64",
						),
					);
					writeFileSync(
						join(real, "package.json"),
						JSON.stringify({
							name: "@scope/parent-pkg-linux-arm64",
							version: "1.0.0",
							os: ["linux"],
							cpu: ["arm64"],
						}),
					);
					writeFileSync(join(real, "addon.node"), elfHeader(AARCH64));
					// Family two: wasm is all there is.
					const wasm = mkdirp(
						join(cwd, "node_modules", "@scope", "plain-pkg-wasm32"),
					);
					writeFileSync(
						join(wasm, "package.json"),
						JSON.stringify({
							name: "@scope/plain-pkg-wasm32",
							version: "1.0.0",
						}),
					);
					writeFileSync(
						join(wasm, "index.js"),
						"module.exports = 1;",
					);
				},
				trace: async () => ({
					files: [
						"node_modules/parent-pkg/package.json",
						"node_modules/plain-pkg/package.json",
						"node_modules/@scope/parent-pkg-linux-arm64/package.json",
						"node_modules/@scope/parent-pkg-linux-arm64/addon.node",
						"node_modules/@scope/plain-pkg-wasm32/package.json",
						"node_modules/@scope/plain-pkg-wasm32/index.js",
					],
				}),
			},
		}).then((r) => Object.keys(r.entries));

		expect(names).toContain(
			"node_modules/@scope/plain-pkg-wasm32/index.js",
		);
		expect(names).toContain(
			"node_modules/@scope/parent-pkg-linux-arm64/addon.node",
		);
	});

	/**
	 * Two versions of one library in the same tree. Keying the "a real build is present" test
	 * on the family name alone conflates them: v1's native build would delete v2's wasm files,
	 * which are the only implementation v2's consumer has.
	 */
	test("keeps a wasm build whose own version ships no native alternative", async () => {
		const names = await traceNativePackages({
			slug: "fn1",
			packages: ["parent-pkg"],
			projectDir: dir,
			deps: {
				install: async (cwd) => {
					writeFileSync(
						join(
							mkdirp(join(cwd, "node_modules", "parent-pkg")),
							"package.json",
						),
						JSON.stringify({
							name: "parent-pkg",
							version: "1.0.0",
						}),
					);
					// foo@1: the real linux-arm64 build.
					const v1 = mkdirp(
						join(cwd, "node_modules", "foo-linux-arm64"),
					);
					writeFileSync(
						join(v1, "package.json"),
						JSON.stringify({
							name: "foo-linux-arm64",
							version: "1.0.0",
							os: ["linux"],
							cpu: ["arm64"],
						}),
					);
					writeFileSync(join(v1, "addon.node"), elfHeader(AARCH64));
					// foo@2, nested: wasm only, and a different version.
					const v2 = mkdirp(
						join(
							cwd,
							"node_modules",
							"other-pkg",
							"node_modules",
							"foo-wasm32",
						),
					);
					writeFileSync(
						join(v2, "package.json"),
						JSON.stringify({
							name: "foo-wasm32",
							version: "2.0.0",
						}),
					);
					writeFileSync(join(v2, "index.js"), "module.exports = 1;");
				},
				trace: async () => ({
					files: [
						"node_modules/parent-pkg/package.json",
						"node_modules/foo-linux-arm64/package.json",
						"node_modules/foo-linux-arm64/addon.node",
						"node_modules/other-pkg/node_modules/foo-wasm32/package.json",
						"node_modules/other-pkg/node_modules/foo-wasm32/index.js",
					],
				}),
			},
		}).then((r) => Object.keys(r.entries));

		expect(names).toContain(
			"node_modules/other-pkg/node_modules/foo-wasm32/index.js",
		);
		expect(names).toContain("node_modules/foo-linux-arm64/addon.node");
	});

	test("pins a scoped package the same way", async () => {
		const pkg = join(dir, "node_modules", "@scope", "dep");
		writeFileSync(
			join(mkdirp(pkg), "package.json"),
			JSON.stringify({ name: "@scope/dep", version: "1.2.3" }),
		);

		let requested: string[] = [];
		await traceNativePackages({
			slug: "fn1",
			packages: ["@scope/dep"],
			projectDir: dir,
			deps: {
				install: async (cwd, specs) => {
					requested = specs;
					writeFileSync(
						join(
							mkdirp(join(cwd, "node_modules", "@scope", "dep")),
							"package.json",
						),
						JSON.stringify({
							name: "@scope/dep",
							version: "1.2.3",
						}),
					);
				},
				trace: async () => ({
					files: ["node_modules/@scope/dep/package.json"],
				}),
			},
		});

		expect(requested).toEqual(["@scope/dep@1.2.3"]);
	});

	// Guessing here would stage code the user has never run, which surfaces as an
	// unreproducible production bug rather than a deploy error.
	test("fails when the staged package is not installed in the project", async () => {
		let installed = false;
		const message = await traceNativePackages({
			slug: "fn1",
			packages: ["not-installed-locally"],
			projectDir: dir,
			deps: {
				install: async () => {
					installed = true;
				},
				trace: async () => ({ files: [] }),
			},
		}).then(
			() => "unexpectedly succeeded",
			(e: unknown) => (e as Error).message,
		);

		expect(message).toMatch(/no installed copy of it could be found/);
		expect(message).toContain("includeFiles: false");
		// Refused before anything was installed, rather than after guessing a version.
		expect(installed).toBe(false);
	});

	test("never reads the user's node_modules for the shipped files", async () => {
		// A file that exists only in the user's tree. If it reaches the archive, the deploy is
		// shipping host-architecture binaries — the failure mode this design exists to avoid.
		const userPkg = join(dir, "node_modules", "host-arch-dep");
		writeFileSync(
			join(mkdirp(userPkg), "package.json"),
			JSON.stringify({ name: "host-arch-dep", version: "1.0.0" }),
		);
		writeFileSync(
			join(userPkg, "host-only.node"),
			"from the user's laptop",
		);

		const message = await traceNativePackages({
			slug: "fn1",
			packages: ["host-arch-dep"],
			projectDir: dir,
			deps: {
				install: async (cwd) => {
					writeFileSync(
						join(
							mkdirp(join(cwd, "node_modules", "host-arch-dep")),
							"package.json",
						),
						JSON.stringify({
							name: "host-arch-dep",
							version: "1.0.0",
						}),
					);
				},
				// Report the user's file as traced. Every traced path is resolved inside the
				// staging tree, so this one is not found there — and is never fetched from the
				// project instead.
				trace: async () => ({
					files: [
						"node_modules/host-arch-dep/package.json",
						"node_modules/host-arch-dep/host-only.node",
					],
				}),
			},
		}).then(
			() => "unexpectedly succeeded",
			(e: unknown) => (e as Error).message,
		);

		// A traced file that is not in staging is an anomaly, and shipping an archive that is
		// quietly missing a file fails at invoke — the failure this path exists to prevent.
		// What matters here is that the host binary was not silently substituted for it.
		expect(message).toMatch(/host-only\.node" disappeared/);
		expect(readFileSync(join(userPkg, "host-only.node"), "utf8")).toBe(
			"from the user's laptop",
		);
	});

	/**
	 * The real thing: install `sharp` for the runtime target and check what would ship.
	 *
	 * A test that merely imports sharp successfully proves nothing — its loader falls through
	 * several tiers silently, so on an x64 host it can report success having loaded the
	 * WebAssembly fallback. These assert the *binary* that would be shipped: the linux-arm64
	 * package is present, it is an aarch64 ELF, its libvips sibling ships too, and the wasm
	 * and musl variants are gone.
	 */
	liveTest(
		"installs and traces a real sharp for the runtime target",
		async () => {
			const { entries } = await traceNativePackages({
				slug: "resize",
				packages: ["sharp"],
				projectDir: dir,
			});
			const names = Object.keys(entries);

			// The addon for the runtime, and the shared library it loads relative to itself.
			const addon = names.find((n) =>
				/@img\/sharp-linux-arm64\/lib\/.*\.node$/.test(n),
			);
			expect(addon).toBeDefined();
			const libvips = names.find((n) =>
				/@img\/sharp-libvips-linux-arm64\/lib\/libvips-cpp\.so/.test(n),
			);
			expect(libvips).toBeDefined();

			// aarch64 ELF, not the host's x64 build.
			const header = Buffer.from(entries[addon as string]);
			expect(header.subarray(0, 4).toString("binary")).toBe("\x7fELF");
			expect(header.readUInt16LE(18)).toBe(0xb7);

			// The tiers sharp would otherwise fall through to, so a broken native path fails
			// loudly instead of quietly running slower code.
			expect(names.filter((n) => n.includes("wasm32"))).toEqual([]);
			expect(names.filter((n) => n.includes("musl"))).toEqual([]);

			// The layout the dynamic linker walks: the addon and its library are siblings under
			// node_modules/@img, not flattened together.
			expect(addon).toMatch(
				/^node_modules\/@img\/sharp-linux-arm64\/lib\//,
			);
			expect(libvips).toMatch(
				/^node_modules\/@img\/sharp-libvips-linux-arm64\/lib\//,
			);
		},
		180_000,
	);

	// A package that declares a platform the runtime is not. npm rejects it as EBADPLATFORM
	// with a message comparing against the *host*, which reads as though the wrong thing was
	// asked for; the deploy has to say what actually happened.
	liveTest(
		"fails the deploy when a package has no build for the runtime target",
		async () => {
			const message = await traceNativePackages({
				slug: "fn1",
				packages: ["@img/sharp-win32-x64"],
				projectDir: dir,
			}).then(
				() => "unexpectedly succeeded",
				(e: unknown) => (e as Error).message,
			);

			expect(message).toMatch(
				/has no build for the Functions runtime \(linux-arm64 \(glibc\)\)/,
			);
			expect(message).toContain("sharp does");
		},
		180_000,
	);
});

function mkdirp(path: string): string {
	mkdirSync(path, { recursive: true });
	return path;
}
