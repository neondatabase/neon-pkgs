import { readdir, readFile } from "node:fs/promises";
import {
	basename,
	dirname,
	isAbsolute,
	join,
	relative,
	resolve,
	sep,
} from "node:path";
import { ErrorCode, PlatformError } from "@neon/config";
import { readElfDynamic } from "../native-detect.js";
import { SYSTEM_LIBRARIES } from "./system-libraries.js";

const ELF_MACHINE_AARCH64 = 0xb7;

/** A shared library, a Python extension module or a versioned `.so.N`. */
const SHARED_LIBRARY = /\.so(\.\d+)*$/;

/** Headless builds of packages that link display libraries the runtime image leaves out. */
export const HEADLESS_REPLACEMENTS: Readonly<Record<string, string>> = {
	"opencv-python": "opencv-python-headless",
	"opencv-contrib-python": "opencv-contrib-python-headless",
};

/**
 * Packages known to open system libraries by name while they run (with `ctypes` or `cffi`),
 * which no ELF header shows. Each library is a soname prefix, so any version counts.
 */
export const LIBRARIES_OPENED_AT_RUN_TIME: Readonly<
	Record<string, readonly string[]>
> = {
	"python-magic": ["libmagic.so"],
	weasyprint: [
		"libpango-1.0.so",
		"libpangoft2-1.0.so",
		"libharfbuzz.so",
		"libfontconfig.so",
	],
	cairocffi: ["libcairo.so"],
	cairosvg: ["libcairo.so"],
	pyvips: ["libvips.so"],
	wand: ["libMagickWand"],
	pyzbar: ["libzbar.so"],
	pylibdmtx: ["libdmtx.so"],
};

export type SharedLibraryCheckOptions = {
	/** The function's key in neon.ts, for messages. */
	slug: string;
	/** The bundle's root: the staged copy, with `.neon/site-packages` inside it. */
	root: string;
	/** Where the bundle's packages are installed. Defaults to `<root>/.neon/site-packages`. */
	sitePackages?: string;
	/** The runtime image's libraries. Defaults to the list that ships with the CLI. */
	systemLibraries?: ReadonlySet<string>;
};

export type SharedLibraryCheckResult = {
	/** Shared libraries checked. */
	checked: number;
	/** Packages that open a library by name that the image doesn't have, for a warning. */
	warnings: string[];
};

type Owner = {
	name: string;
	version: string;
	/** Its wheel is pure Python (every tag is `-any`), so nothing compiled in it is loaded. */
	pure: boolean;
};

/**
 * Check that every compiled file in a bundle can load in the runtime: it is built for
 * Linux arm64, and every library it needs (`DT_NEEDED`) is either shipped in the same wheel
 * or provided by the runtime image. Nothing is run; only ELF headers are read.
 *
 * A missing library otherwise appears only once the code is imported in the VM, for example
 * `ImportError: libGL.so.1` from `opencv-python`. Anything left over fails, naming the
 * package and the libraries, with the headless build where there is one. Files that aren't
 * from a package (the function's own) may use libraries shipped next to them.
 *
 * A short list of packages that open libraries by name at run time can't be checked this way,
 * so they get a warning when the image lacks what they open.
 */
export async function checkSharedLibraries(
	options: SharedLibraryCheckOptions,
): Promise<SharedLibraryCheckResult> {
	const root = resolve(options.root);
	const sitePackages = resolve(
		options.sitePackages ?? join(root, ".neon", "site-packages"),
	);
	const system = options.systemLibraries ?? SYSTEM_LIBRARIES;
	const { owners, distributions } = await readOwnership(sitePackages);

	const files = await sharedLibraries(root);
	const bundled = await everyFile(root);
	const groups = new Map<string, { owner?: Owner; files: string[] }>();
	for (const file of files) {
		const owner = owners.get(file);
		const key = owner === undefined ? "" : owner.name;
		const group = groups.get(key) ?? {
			...(owner ? { owner } : {}),
			files: [],
		};
		group.files.push(file);
		groups.set(key, group);
	}

	const wrongPlatform: string[] = [];
	const missing: string[] = [];
	const warnings: string[] = [];
	for (const group of groups.values()) {
		const infos = await Promise.all(
			group.files.map(async (file) => ({
				file,
				info: await readElfDynamic(file),
			})),
		);
		const provided = new Set<string>();
		for (const { file, info } of infos) {
			provided.add(basename(file));
			if (info?.soname !== undefined) provided.add(info.soname);
		}
		const needs = new Map<string, string[]>();
		// What the loader finds through a file's RUNPATH counts too: torchvision's _C.so
		// names $ORIGIN/../torch/lib, where the torch wheel ships libc10.so.
		const onRunpath = (file: string, library: string, runpath: string[]) =>
			runpath.some((dir) => {
				const expanded = dir.replace(
					/\$(ORIGIN\b|\{ORIGIN\})/g,
					// A function, so a "$" in the path isn't read as a replacement pattern.
					() => dirname(file),
				);
				const candidate = resolve(expanded, library);
				return isInside(candidate, root) && bundled.has(candidate);
			});
		for (const { file, info } of infos) {
			const shown = relative(root, file).split(sep).join("/");
			if (info === undefined || info.machine !== ELF_MACHINE_AARCH64) {
				if (group.owner?.pure) {
					// Data a pure-Python wheel ships, such as a helper for another platform:
					// the developer can't remove it, and the runtime never imports it.
					warnings.push(
						`Function "${options.slug}": ${shown} (from ${describe(group.owner)}) isn't built for Linux arm64. ${group.owner.name} is pure Python, so it ships as is, but nothing can load it on Neon.`,
					);
					continue;
				}
				wrongPlatform.push(
					`- ${shown}${group.owner ? ` (from ${describe(group.owner)})` : ""} isn't built for Linux arm64${info === undefined ? "" : ` (ELF machine 0x${info.machine.toString(16)})`}.`,
				);
				continue;
			}
			for (const library of info.needed) {
				if (provided.has(library) || system.has(library)) continue;
				if (onRunpath(file, library, info.runpath ?? [])) continue;
				needs.set(library, [...(needs.get(library) ?? []), shown]);
			}
		}
		if (needs.size === 0) continue;
		const libraries = [...needs.keys()].sort();
		const who = group.owner
			? describe(group.owner)
			: "The function's own files";
		const headless = group.owner
			? HEADLESS_REPLACEMENTS[normalizeName(group.owner.name)]
			: undefined;
		missing.push(
			[
				`- ${who} need${group.owner ? "s" : ""} ${libraries.join(", ")}, which the runtime image doesn't have${group.owner ? "" : ` (${[...new Set([...needs.values()].flat())].join(", ")})`}.`,
				headless === undefined
					? undefined
					: `  Use ${headless} instead: it is the same package without the display libraries.`,
			]
				.filter((line) => line !== undefined)
				.join("\n"),
		);
	}

	if (wrongPlatform.length > 0 || missing.length > 0) {
		throw new PlatformError(
			ErrorCode.InvalidConfig,
			[
				`Function "${options.slug}" has compiled code that can't load on Neon:`,
				...wrongPlatform,
				...missing,
				...(missing.length > 0
					? [
							"",
							"A bundle can't add system libraries. If a package needs one the runtime image lacks, ask Neon to add it to the runtime, or use a build of the package that includes it.",
						]
					: []),
			].join("\n"),
		);
	}

	for (const owner of distributions) {
		const opens = LIBRARIES_OPENED_AT_RUN_TIME[normalizeName(owner.name)];
		if (opens === undefined) continue;
		const absent = opens.filter(
			(prefix) =>
				![...system].some((library) => library.startsWith(prefix)),
		);
		if (absent.length === 0) continue;
		warnings.push(
			`Function "${options.slug}": ${describe(owner)} loads ${absent.join(", ")} by name when it runs, and the runtime image doesn't have ${absent.length > 1 ? "them" : "it"}, so the parts of it that need ${absent.length > 1 ? "them" : "it"} will fail on Neon.`,
		);
	}
	return { checked: files.length, warnings };
}

/** Which installed distribution each file in site-packages belongs to, from RECORD. */
async function readOwnership(sitePackages: string): Promise<{
	owners: Map<string, Owner>;
	distributions: Owner[];
}> {
	const owners = new Map<string, Owner>();
	const distributions: Owner[] = [];
	const entries = await readdir(sitePackages, { withFileTypes: true }).catch(
		() => [],
	);
	for (const entry of entries) {
		if (!entry.isDirectory() || !entry.name.endsWith(".dist-info"))
			continue;
		const dir = join(sitePackages, entry.name);
		const metadata = await readFile(join(dir, "METADATA"), "utf8").catch(
			() => "",
		);
		const tags = (
			await readFile(join(dir, "WHEEL"), "utf8").catch(() => "")
		)
			.split(/\r?\n/)
			.filter((line) => line.toLowerCase().startsWith("tag:"))
			.map((line) => line.slice("tag:".length).trim());
		const owner: Owner = {
			name:
				header(metadata, "Name") ??
				entry.name.replace(/-[^-]*\.dist-info$/, ""),
			version: header(metadata, "Version") ?? "",
			pure: tags.length > 0 && tags.every((tag) => tag.endsWith("-any")),
		};
		distributions.push(owner);
		const record = await readFile(join(dir, "RECORD"), "utf8").catch(
			() => "",
		);
		for (const line of record.split(/\r?\n/)) {
			const path = recordPath(line);
			if (path !== undefined)
				owners.set(resolve(sitePackages, path), owner);
		}
	}
	return {
		owners,
		distributions: distributions.sort((a, b) =>
			a.name.localeCompare(b.name),
		),
	};
}

/** The path of a RECORD line, which is CSV: a path with a comma in it is quoted. */
function recordPath(line: string): string | undefined {
	if (line === "") return undefined;
	if (line.startsWith('"')) {
		const end = line.indexOf('",');
		return end === -1 ? undefined : line.slice(1, end).replace(/""/g, '"');
	}
	const comma = line.indexOf(",");
	return comma === -1 ? line : line.slice(0, comma);
}

/** Every file under `root`, as absolute paths. */
async function everyFile(root: string): Promise<Set<string>> {
	const found = new Set<string>();
	const walk = async (dir: string) => {
		for (const entry of await readdir(dir, { withFileTypes: true })) {
			const path = join(dir, entry.name);
			if (entry.isDirectory()) await walk(path);
			else if (entry.isFile()) found.add(path);
		}
	};
	await walk(root);
	return found;
}

function isInside(path: string, root: string): boolean {
	const rel = relative(root, path);
	return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/** Every shared library under `root`, as absolute paths. Symlinks are left out. */
async function sharedLibraries(root: string): Promise<string[]> {
	const found: string[] = [];
	const walk = async (dir: string) => {
		for (const entry of await readdir(dir, { withFileTypes: true })) {
			const path = join(dir, entry.name);
			if (entry.isDirectory()) await walk(path);
			else if (entry.isFile() && SHARED_LIBRARY.test(entry.name))
				found.push(path);
		}
	};
	await walk(root);
	return found.sort();
}

function describe(owner: Owner): string {
	return `${owner.name} ${owner.version}`.trim();
}

function normalizeName(name: string): string {
	return name.toLowerCase().replace(/[-_.]+/g, "-");
}

function header(text: string, key: string): string | undefined {
	const prefix = `${key.toLowerCase()}:`;
	const line = text
		.split(/\r?\n/)
		.find((candidate) => candidate.toLowerCase().startsWith(prefix));
	return line?.slice(prefix.length).trim();
}
