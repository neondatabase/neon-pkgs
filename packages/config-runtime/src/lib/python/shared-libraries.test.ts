import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { readElfDynamic } from "../native-detect.js";
import { checkSharedLibraries } from "./shared-libraries.js";
import { SYSTEM_LIBRARIES } from "./system-libraries.js";
import { failure } from "./test-utils.js";

const AARCH64 = 0xb7;
const X86_64 = 0x3e;

/**
 * A minimal 64-bit little-endian ELF shared object: one PT_LOAD covering the file at
 * address 0, and a PT_DYNAMIC with the given DT_NEEDED and DT_SONAME entries.
 */
const elf = (
	spec: {
		machine?: number;
		needed?: string[];
		soname?: string;
		runpath?: string;
	} = {},
) => {
	const needed = spec.needed ?? [];
	const names = [
		...needed,
		...(spec.soname ? [spec.soname] : []),
		...(spec.runpath ? [spec.runpath] : []),
	];
	const offsets = new Map<string, number>();
	let strtab = Buffer.from([0]);
	for (const name of names) {
		offsets.set(name, strtab.length);
		strtab = Buffer.concat([strtab, Buffer.from(`${name}\0`)]);
	}
	const phnum = 2;
	const strtabOffset = 64 + 56 * phnum;
	const dynamicOffset = Math.ceil((strtabOffset + strtab.length) / 8) * 8;
	const dynamic: [number, number][] = [
		...needed.map((name): [number, number] => [1, offsets.get(name) ?? 0]),
		...(spec.soname
			? [[14, offsets.get(spec.soname) ?? 0] as [number, number]]
			: []),
		...(spec.runpath
			? [[29, offsets.get(spec.runpath) ?? 0] as [number, number]]
			: []),
		[5, strtabOffset],
		[0, 0],
	];
	const total = dynamicOffset + dynamic.length * 16;
	const file = Buffer.alloc(total);
	file.write("\x7fELF", 0, "binary");
	file[4] = 2;
	file[5] = 1;
	file[6] = 1;
	file.writeUInt16LE(3, 16);
	file.writeUInt16LE(spec.machine ?? AARCH64, 18);
	file.writeUInt32LE(1, 20);
	file.writeBigUInt64LE(64n, 32);
	file.writeUInt16LE(64, 52);
	file.writeUInt16LE(56, 54);
	file.writeUInt16LE(phnum, 56);
	const phdr = (
		index: number,
		type: number,
		offset: number,
		size: number,
	) => {
		const at = 64 + index * 56;
		file.writeUInt32LE(type, at);
		file.writeBigUInt64LE(BigInt(offset), at + 8);
		file.writeBigUInt64LE(BigInt(offset), at + 16);
		file.writeBigUInt64LE(BigInt(offset), at + 24);
		file.writeBigUInt64LE(BigInt(size), at + 32);
		file.writeBigUInt64LE(BigInt(size), at + 40);
	};
	phdr(0, 1, 0, total);
	phdr(1, 2, dynamicOffset, dynamic.length * 16);
	strtab.copy(file, strtabOffset);
	dynamic.forEach(([tag, value], i) => {
		file.writeBigInt64LE(BigInt(tag), dynamicOffset + i * 16);
		file.writeBigUInt64LE(BigInt(value), dynamicOffset + i * 16 + 8);
	});
	return file;
};

let root: string;
let site: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "neon-shared-libs-"));
	site = join(root, ".neon/site-packages");
	mkdirSync(site, { recursive: true });
});
afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

const write = (path: string, contents: string | Buffer) => {
	mkdirSync(dirname(join(root, path)), { recursive: true });
	writeFileSync(join(root, path), contents);
};

/** An installed distribution: its files under site-packages, listed in its RECORD. */
const distribution = (
	name: string,
	version: string,
	files: Record<string, Buffer | string>,
) => {
	const info = `${name.replace(/-/g, "_")}-${version}.dist-info`;
	for (const [path, contents] of Object.entries(files)) {
		write(`.neon/site-packages/${path}`, contents);
	}
	write(
		`.neon/site-packages/${info}/METADATA`,
		`Metadata-Version: 2.1\nName: ${name}\nVersion: ${version}\n`,
	);
	write(
		`.neon/site-packages/${info}/RECORD`,
		`${Object.keys(files)
			.map((path) => `${path},sha256=x,1`)
			.join("\n")}\n${info}/RECORD,,\n`,
	);
};

const check = (systemLibraries?: ReadonlySet<string>) =>
	checkSharedLibraries({
		slug: "api",
		root,
		...(systemLibraries ? { systemLibraries } : {}),
	});

describe("readElfDynamic", () => {
	test("reads DT_NEEDED, DT_SONAME and the machine", async () => {
		write(
			"lib.so",
			elf({
				needed: ["libz.so.1", "libc.so.6"],
				soname: "libthing.so.2",
			}),
		);
		await expect(readElfDynamic(join(root, "lib.so"))).resolves.toEqual({
			machine: AARCH64,
			needed: ["libz.so.1", "libc.so.6"],
			soname: "libthing.so.2",
		});
	});

	test("reports another architecture's machine", async () => {
		write("lib.so", elf({ machine: X86_64 }));
		await expect(
			readElfDynamic(join(root, "lib.so")),
		).resolves.toMatchObject({
			machine: X86_64,
		});
	});

	test("returns undefined for a file that isn't ELF", async () => {
		write("mach-o.so", Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0, 0, 0, 0]));
		await expect(
			readElfDynamic(join(root, "mach-o.so")),
		).resolves.toBeUndefined();
	});

	test("reads a real library on this machine when it is arm64 Linux", async () => {
		if (process.platform !== "linux" || process.arch !== "arm64") return;
		const info = await readElfDynamic("/lib/aarch64-linux-gnu/libz.so.1");
		expect(info?.machine).toBe(AARCH64);
		expect(info?.soname).toBe("libz.so.1");
		expect(info?.needed).toContain("libc.so.6");
	});
});

describe("checkSharedLibraries", () => {
	test("passes libraries from the same wheel and from the image", async () => {
		distribution("psycopg-binary", "3.3.9", {
			"psycopg_binary/_psycopg.cpython-314-aarch64-linux-gnu.so": elf({
				needed: ["libpq-9b6c9a8a.so.5.16", "libz.so.1", "libc.so.6"],
			}),
			// Found by its soname, as the loader does, not only by its file name.
			"psycopg_binary.libs/libpq-renamed.so": elf({
				soname: "libpq-9b6c9a8a.so.5.16",
				needed: ["libc.so.6"],
			}),
		});
		await expect(check()).resolves.toEqual({ checked: 2, warnings: [] });
	});

	test("fails naming the package and every library the image lacks, with the headless build", async () => {
		distribution("opencv-python", "5.1.0.95", {
			"cv2/cv2.abi3.so": elf({
				needed: ["libGL.so.1", "libX11.so.6", "libz.so.1"],
			}),
			"cv2/other.so": elf({ needed: ["libxcb.so.1", "libGL.so.1"] }),
		});
		const message = await failure(check());
		expect(message).toContain(
			'Function "api" has compiled code that can\'t load on Neon:',
		);
		expect(message).toContain(
			"- opencv-python 5.1.0.95 needs libGL.so.1, libX11.so.6, libxcb.so.1, which the runtime image doesn't have.",
		);
		expect(message).toContain("Use opencv-python-headless instead");
		expect(message).toContain("ask Neon to add it to the runtime");
	});

	test("a library in another wheel doesn't count", async () => {
		distribution("provider", "1.0", {
			"provider.libs/libshared.so.1": elf(),
		});
		distribution("consumer", "1.0", {
			"consumer/ext.so": elf({ needed: ["libshared.so.1"] }),
		});
		const message = await failure(check());
		expect(message).toContain("- consumer 1.0 needs libshared.so.1");
	});

	test("a library in another wheel counts when the RUNPATH names where it is", async () => {
		distribution("torch", "2.9.0", {
			"torch/lib/libc10.so": elf({ soname: "libc10.so" }),
		});
		distribution("torchvision", "0.24.0", {
			"torchvision/_C.so": elf({
				needed: ["libc10.so"],
				runpath: "$ORIGIN/../torch/lib",
			}),
		});
		await expect(check()).resolves.toMatchObject({ checked: 2 });
	});

	test("fails for a library built for another platform", async () => {
		distribution("intel", "1.0", {
			"intel/ext.so": elf({ machine: X86_64 }),
		});
		write(
			"vendor/mac.so",
			Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0, 0, 0, 0]),
		);
		const message = await failure(check());
		expect(message).toContain(
			"- .neon/site-packages/intel/ext.so (from intel 1.0) isn't built for Linux arm64 (ELF machine 0x3e).",
		);
		expect(message).toContain(
			"- vendor/mac.so isn't built for Linux arm64.",
		);
	});

	test("only warns for another platform's library in a pure-Python wheel", async () => {
		distribution("debugpy", "1.8.0", {
			"debugpy/attach_linux_amd64.so": elf({ machine: X86_64 }),
		});
		write(
			".neon/site-packages/debugpy-1.8.0.dist-info/WHEEL",
			"Wheel-Version: 1.0\nTag: py2-none-any\nTag: py3-none-any\n",
		);
		const result = await check();
		expect(result.warnings).toEqual([
			'Function "api": .neon/site-packages/debugpy/attach_linux_amd64.so (from debugpy 1.8.0) isn\'t built for Linux arm64. debugpy is pure Python, so it ships as is, but nothing can load it on Neon.',
		]);
	});

	test("the function's own libraries may use each other and the image", async () => {
		write("native/ext.so", elf({ needed: ["libhelper.so", "libm.so.6"] }));
		write("native/libhelper.so", elf({ needed: ["libc.so.6"] }));
		await expect(check()).resolves.toMatchObject({ checked: 2 });
	});

	test("the function's own libraries fail when they need something missing", async () => {
		write("native/ext.so", elf({ needed: ["libmissing.so.3"] }));
		const message = await failure(check());
		expect(message).toContain(
			"- The function's own files need libmissing.so.3, which the runtime image doesn't have (native/ext.so).",
		);
	});

	test("warns for a package that opens a library by name that the image lacks", async () => {
		distribution("python-magic", "0.4.27", { "magic/__init__.py": "" });
		const result = await check();
		expect(result.warnings).toEqual([
			expect.stringContaining(
				"python-magic 0.4.27 loads libmagic.so by name when it runs",
			),
		]);
		const withMagic = new Set([...SYSTEM_LIBRARIES, "libmagic.so.1"]);
		await expect(check(withMagic)).resolves.toMatchObject({ warnings: [] });
	});
});

describe("the shipped library list", () => {
	test("has what the image promises, and none of what it leaves out", () => {
		for (const library of [
			"libc.so.6",
			"libm.so.6",
			"libstdc++.so.6",
			"libgcc_s.so.1",
			"libz.so.1",
			"libpq.so.5",
			"libexpat.so.1",
			"libglib-2.0.so.0",
			"libatomic.so.1",
		]) {
			expect(SYSTEM_LIBRARIES.has(library)).toBe(true);
		}
		for (const library of [
			"libGL.so.1",
			"libX11.so.6",
			"libXext.so.6",
			"libXrender.so.1",
			"libICE.so.6",
			"libSM.so.6",
		]) {
			expect(SYSTEM_LIBRARIES.has(library)).toBe(false);
		}
		for (const library of SYSTEM_LIBRARIES) expect(library).toMatch(/\.so/);
	});
});

/**
 * Real wheels, fetched the way a deploy would: uv on PATH (or `NEON_TEST_UV`), with the
 * machine's own uv configuration for the package index. Like the npm-backed native tests,
 * these reach the registry.
 */
const uv = (() => {
	const candidate = process.env.NEON_TEST_UV ?? "uv";
	return spawnSync(candidate, ["--version"]).status === 0
		? candidate
		: undefined;
})();

describe.skipIf(uv === undefined)(
	`real wheels ${uv ? "" : "(skipped: needs uv on PATH or NEON_TEST_UV, and the package index)"}`,
	() => {
		const fetch = (requirement: string) => {
			const result = spawnSync(
				uv ?? "uv",
				[
					"pip",
					"install",
					"--target",
					site,
					"--no-deps",
					"--python-platform",
					"aarch64-manylinux_2_40",
					"--python-version",
					"3.14",
					requirement,
				],
				{ encoding: "utf8" },
			);
			expect(result.stderr).not.toMatch(/^error/m);
			expect(result.status).toBe(0);
		};

		test("psycopg-binary 3.3.9 passes", async () => {
			fetch("psycopg-binary==3.3.9");
			const result = await check();
			expect(result.checked).toBeGreaterThan(10);
			expect(result.warnings).toEqual([]);
		}, 300_000);

		test("opencv-python fails on its display libraries and suggests the headless build", async () => {
			fetch("opencv-python==5.1.0.95");
			const message = await failure(check());
			expect(message).toMatch(
				/- opencv-python 5\.1\.0\.95 needs .*libGL\.so\.1/,
			);
			expect(message).toContain("Use opencv-python-headless instead");
		}, 300_000);
	},
);
