import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "fflate";
import YAML from "yaml";
import { experimentalEnabled } from "../env.js";
import { isNetworkError } from "../errors.js";
import { log } from "../log.js";
import { githubRequestHeaders } from "../utils/github_headers.js";

/**
 * A scaffold template that lives in a subdirectory of a public GitHub repo we
 * control. Bootstrapping copies that subdirectory into a target folder —
 * conceptually the same as `degit user/repo/subdir`, but implemented in-house.
 *
 * The whole template is pulled in a single request: we download the repo's
 * gzipped tarball from `codeload.github.com` and extract only the subdir we
 * want. That endpoint is unauthenticated and is NOT subject to the 60-requests
 * per-hour limit of the REST API (`api.github.com`), so bootstrapping works out
 * of the box on shared/corporate networks without a GITHUB_TOKEN. We lean on
 * `fflate` for gunzip and parse the tar in-house, so we never pull in a heavy
 * dependency tree just to copy a few files.
 */

/**
 * Neon features that a template or project may require.
 * Each feature maps to a setup phase that the orchestrator can run.
 */
export type NeonFeature =
	| "database"
	| "auth"
	| "functions"
	| "ai-gateway"
	| "object-storage";

/** Default features when a template doesn't specify `requires`. */
const DEFAULT_REQUIRES: NeonFeature[] = ["database"];

export type BootstrapTemplate = {
	/** Stable id used by `--template` and analytics. */
	id: string;
	/** Human label shown in the interactive selector. */
	title: string;
	/** One-line description shown under the title in the selector. */
	description: string;
	/**
	 * Libraries/frameworks that shape the project (e.g. "Hono", "Drizzle").
	 * Rendered next to the title in the picker so the row reads
	 * "Title (tools)". Optional — older manifests omit it.
	 */
	tools?: string[];
	/**
	 * Neon services the template uses (e.g. "Postgres", "Functions"). Surfaced
	 * alongside the description in the focused row's hint. Optional — older
	 * manifests omit it.
	 */
	services?: string[];
	/** Neon features this template needs (defaults to ["database"]). */
	requires: NeonFeature[];
	source: GithubSource | LocalSource;
};

type GithubSource = {
	owner: string;
	repo: string;
	/** Branch (or tag) the template is pulled from. */
	ref: string;
	/** Subdirectory within the repo to copy (no leading/trailing slash). */
	subdir: string;
};

/** Only a `file:` manifest can name one. */
type LocalSource = {
	/** Absolute path of the directory to copy. */
	path: string;
};

/**
 * Hardcoded fallback used when every remote manifest source is unreachable.
 * Kept in sync with `neondatabase/examples/bootstrap.yaml` (the source of
 * truth) so that, even fully offline from the manifest, the picker still offers
 * the full set of starters rather than a single template.
 */
export const FALLBACK_TEMPLATES: BootstrapTemplate[] = [
	{
		id: "hono",
		title: "REST API",
		description:
			"A Hono REST API on Neon Functions, backed by Lakebase Postgres via Drizzle.",
		tools: ["Hono", "Drizzle"],
		services: ["Postgres", "Functions"],
		requires: ["database", "functions"],
		source: {
			owner: "neondatabase",
			repo: "examples",
			ref: "main",
			subdir: "with-hono",
		},
	},
	{
		id: "ai-sdk",
		title: "Image-generation agent",
		description:
			"A Vercel AI SDK agent that streams chat through the Neon AI Gateway and stores generated images in Neon object storage, indexed in Postgres via Drizzle.",
		tools: ["AI SDK", "Drizzle"],
		services: ["Postgres", "Functions", "Object Storage", "AI Gateway"],
		requires: ["database", "functions", "object-storage", "ai-gateway"],
		source: {
			owner: "neondatabase",
			repo: "examples",
			ref: "main",
			subdir: "with-ai-sdk",
		},
	},
	{
		id: "mastra",
		title: "Personal-assistant agent",
		description:
			"A Mastra agent that streams chat through the Neon AI Gateway and uses Mastra Memory on Lakebase Postgres to remember you across threads.",
		tools: ["Mastra", "Mastra Memory"],
		services: ["Postgres", "Functions", "AI Gateway"],
		requires: ["database", "functions", "ai-gateway"],
		source: {
			owner: "neondatabase",
			repo: "examples",
			ref: "main",
			subdir: "with-mastra",
		},
	},
];

export const templateIds = (templates: BootstrapTemplate[]): string =>
	templates.map((t) => t.id).join(", ");

export const findTemplate = (
	templates: BootstrapTemplate[],
	id: string,
): BootstrapTemplate | undefined => templates.find((t) => t.id === id);

/** A single file or symlink to materialize, already resolved with its bytes. */
export type TemplateFile =
	| {
			kind: "file";
			/** Path relative to the target directory (subdir prefix stripped). */
			path: string;
			bytes: Buffer;
			executable: boolean;
	  }
	| {
			kind: "symlink";
			path: string;
			/** The (relative) link target. */
			target: string;
	  };

// The codeload host is overridable so the e2e tests can point the downloader at
// a local server (the same trick `--api-host` uses to redirect the Neon API).
const codeloadBase = (env: NodeJS.ProcessEnv = process.env): string =>
	env.NEON_BOOTSTRAP_GITHUB_CODELOAD ?? "https://codeload.github.com";

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null;

/**
 * Normalize a manifest entry's string list (`tools` or `services`) into a clean
 * array. Tolerant by design: a missing or non-array value yields `undefined`,
 * and non-string/blank items are dropped, so a malformed list never sinks an
 * otherwise-valid template (it just renders without that detail).
 */
const parseStringList = (value: unknown): string[] | undefined => {
	if (!Array.isArray(value)) return undefined;
	const items = value.filter(
		(item): item is string =>
			typeof item === "string" && item.trim() !== "",
	);
	return items.length > 0 ? items : undefined;
};

// ---------------------------------------------------------------------------
// Remote template manifest
// ---------------------------------------------------------------------------

// Primary manifest host is neon.com (CDN-backed, no GitHub rate limiting), with
// the raw GitHub copy as a fallback and the hardcoded list as the last resort.
// A single env override (used by tests) short-circuits the chain.
const NEON_MANIFEST_URL = "https://neon.com/bootstrap/templates.yaml";
const GITHUB_RAW_MANIFEST_URL =
	"https://raw.githubusercontent.com/neondatabase/examples/main/bootstrap.yaml";

function manifestUrls(): string[] {
	const override = process.env.NEON_BOOTSTRAP_MANIFEST_URL;
	if (override) return [override];
	return [NEON_MANIFEST_URL, GITHUB_RAW_MANIFEST_URL];
}

/** `localDir` is the directory of a `file:` manifest; `source.path` resolves against it. */
export function parseManifest(
	text: string,
	localDir?: string,
): BootstrapTemplate[] {
	const data: unknown = YAML.parse(text);
	if (!isRecord(data) || !Array.isArray(data.templates)) {
		throw new Error(
			'Invalid bootstrap manifest: missing "templates" array.',
		);
	}
	const templates: BootstrapTemplate[] = [];
	for (const item of data.templates) {
		if (
			!isRecord(item) ||
			typeof item.id !== "string" ||
			typeof item.title !== "string" ||
			typeof item.description !== "string" ||
			!isRecord(item.source)
		) {
			continue;
		}
		const source = parseSource(item.source, localDir);
		if (source === undefined) continue;
		// Parse requires — accept a string array, default to ["database"].
		const requires: NeonFeature[] =
			Array.isArray(item.requires) &&
			item.requires.every((r: unknown) => typeof r === "string")
				? (item.requires as NeonFeature[])
				: DEFAULT_REQUIRES;
		const tools = parseStringList(item.tools);
		const services = parseStringList(item.services);
		templates.push({
			id: item.id,
			title: item.title,
			description: item.description,
			...(tools ? { tools } : {}),
			...(services ? { services } : {}),
			requires,
			source,
		});
	}
	return templates;
}

const parseSource = (
	source: Record<string, unknown>,
	localDir: string | undefined,
): BootstrapTemplate["source"] | undefined => {
	if (localDir !== undefined && typeof source.path === "string") {
		return { path: resolve(localDir, source.path) };
	}
	const { owner, repo, ref, subdir } = source;
	return typeof owner === "string" &&
		typeof repo === "string" &&
		typeof ref === "string" &&
		typeof subdir === "string"
		? { owner, repo, ref, subdir }
		: undefined;
};

const readManifest = async (url: string): Promise<BootstrapTemplate[]> => {
	if (experimentalEnabled() && url.startsWith("file:")) {
		const path = fileURLToPath(url);
		return parseManifest(readFileSync(path, "utf8"), dirname(path));
	}
	const res = await fetch(url, {
		headers: githubRequestHeaders(url),
		signal: AbortSignal.timeout(10_000),
	});
	if (!res.ok) throw new Error(`HTTP ${res.status}`);
	return parseManifest(await res.text());
};

/**
 * Fetch the template manifest, trying each source in {@link manifestUrls} in
 * order and returning the first that yields a non-empty template list. Falls
 * back to the hardcoded list when every source is unreachable or empty, so the
 * picker never fails just because a host is down.
 */
export async function fetchTemplates(): Promise<BootstrapTemplate[]> {
	for (const url of manifestUrls()) {
		try {
			const templates = await readManifest(url);
			if (templates.length > 0) return templates;
		} catch {
			// Try the next source.
		}
	}
	return FALLBACK_TEMPLATES;
}

const EXPERIMENTAL_TEMPLATE_IDS = ["app", "app-external"];

export const isExperimentalTemplate = (id: string): boolean =>
	experimentalEnabled() && EXPERIMENTAL_TEMPLATE_IDS.includes(id);

/**
 * These templates have no public source, so falling back to the public list, as
 * {@link fetchTemplates} does, would report a broken manifest as an unknown template.
 */
export const fetchExperimentalTemplate = async (
	id: string,
): Promise<BootstrapTemplate> => {
	const url = process.env.NEON_BOOTSTRAP_MANIFEST_URL;
	if (!url) {
		throw new BootstrapInputError(
			`Template "${id}" has no public source yet. Set NEON_BOOTSTRAP_MANIFEST_URL to a manifest that lists it.`,
			"TEMPLATE_SOURCE_UNAVAILABLE",
		);
	}
	let templates: BootstrapTemplate[];
	try {
		templates = await readManifest(url);
	} catch (error) {
		throw new BootstrapInputError(
			`Can't read the manifest set in NEON_BOOTSTRAP_MANIFEST_URL: ${manifestFailure(error)}.`,
			"TEMPLATE_SOURCE_UNAVAILABLE",
		);
	}
	const template = findTemplate(templates, id);
	if (!template) {
		throw new BootstrapInputError(
			`The manifest set in NEON_BOOTSTRAP_MANIFEST_URL does not list template "${id}".`,
			"TEMPLATE_SOURCE_UNAVAILABLE",
		);
	}
	return template;
};

/** {@link fetchExperimentalTemplate} for callers that offer the template only when it exists. */
export const findExperimentalTemplate = async (
	id: string,
): Promise<BootstrapTemplate | undefined> => {
	if (!process.env.NEON_BOOTSTRAP_MANIFEST_URL) return undefined;
	try {
		const template = await fetchExperimentalTemplate(id);
		if ("path" in template.source) {
			readLocalTemplate(template.source.path);
			return template;
		}
		const { owner, repo, ref } = template.source;
		const url = githubTarballUrl(owner, repo, ref);
		const res = await fetch(url, {
			method: "HEAD",
			headers: githubRequestHeaders(url),
			signal: AbortSignal.timeout(10_000),
		});
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		return template;
	} catch (error) {
		log.debug("Template %s is not available: %s", id, error);
		return undefined;
	}
};

/**
 * A file error's message contains the path, which must not reach error telemetry, and
 * `fetch failed` would be reported as the Neon API being unreachable.
 */
const manifestFailure = (error: unknown): string => {
	const code = errnoCode(error);
	if (code !== undefined) return code;
	if (isNetworkError(error)) return "the server did not respond";
	return error instanceof Error ? error.message : String(error);
};

// ---------------------------------------------------------------------------
// Tar parsing
// ---------------------------------------------------------------------------

/** A raw entry decoded from a tar stream, before subdir filtering. */
type TarEntry = {
	/** Full path as stored in the archive (includes the top-level dir). */
	name: string;
	/** POSIX type flag: '0' file, '5' directory, '2' symlink, etc. */
	type: string;
	/** File permission bits. */
	mode: number;
	/** Symlink target (for type '2'). */
	linkname: string;
	/** File contents (for type '0'). */
	data: Buffer;
};

const TAR_BLOCK = 512;

const readTarString = (buf: Buffer, offset: number, length: number): string => {
	let end = offset;
	const max = offset + length;
	while (end < max && buf[end] !== 0) end++;
	return buf.toString("utf8", offset, end);
};

const readTarOctal = (buf: Buffer, offset: number, length: number): number => {
	const text = readTarString(buf, offset, length).trim();
	if (text === "") return 0;
	const value = parseInt(text, 8);
	return Number.isNaN(value) ? 0 : value;
};

const isZeroBlock = (buf: Buffer, offset: number): boolean => {
	for (let i = offset; i < offset + TAR_BLOCK; i++) {
		if (buf[i] !== 0) return false;
	}
	return true;
};

/**
 * Parse pax extended-header records ("<len> <key>=<value>\n"). GitHub uses
 * these for the global header and for any path that doesn't fit the legacy
 * 100-byte name field, so we must honor at least `path` and `linkpath`.
 */
const parsePaxRecords = (data: Buffer): Record<string, string> => {
	const records: Record<string, string> = {};
	let pos = 0;
	const text = data.toString("utf8");
	while (pos < text.length) {
		const space = text.indexOf(" ", pos);
		if (space === -1) break;
		const len = parseInt(text.slice(pos, space), 10);
		if (Number.isNaN(len) || len <= 0) break;
		const record = text.slice(space + 1, pos + len - 1); // drop trailing "\n"
		const eq = record.indexOf("=");
		if (eq !== -1) records[record.slice(0, eq)] = record.slice(eq + 1);
		pos += len;
	}
	return records;
};

/**
 * Decode a (decompressed) tar archive into its file/symlink entries. Pure and
 * dependency-free so it can be unit tested without touching the network.
 * Handles the ustar `prefix` field, pax extended headers (type 'x'/'g'), and
 * GNU long-name/long-link headers (type 'L'/'K') so deep template paths and
 * long symlink targets round-trip correctly.
 */
export const parseTar = (buf: Buffer): TarEntry[] => {
	const entries: TarEntry[] = [];
	// Overrides carried from a preceding pax/GNU header to the next real entry.
	let overridePath: string | undefined;
	let overrideLink: string | undefined;
	let offset = 0;

	while (offset + TAR_BLOCK <= buf.length) {
		if (isZeroBlock(buf, offset)) break;

		let name = readTarString(buf, offset, 100);
		const mode = readTarOctal(buf, offset + 100, 8);
		const size = readTarOctal(buf, offset + 124, 12);
		const typeByte = buf[offset + 156];
		const type = typeByte === 0 ? "0" : String.fromCharCode(typeByte);
		let linkname = readTarString(buf, offset + 157, 100);
		const magic = readTarString(buf, offset + 257, 6);
		if (magic.startsWith("ustar")) {
			const prefix = readTarString(buf, offset + 345, 155);
			if (prefix !== "") name = `${prefix}/${name}`;
		}

		offset += TAR_BLOCK;
		const data = buf.subarray(offset, offset + size);
		offset += Math.ceil(size / TAR_BLOCK) * TAR_BLOCK;

		if (type === "x") {
			const records = parsePaxRecords(data);
			if (records.path !== undefined) overridePath = records.path;
			if (records.linkpath !== undefined) overrideLink = records.linkpath;
			continue;
		}
		if (type === "g") {
			// Global pax header (e.g. GitHub's comment block): not per-entry state.
			continue;
		}
		if (type === "L" || type === "K") {
			const longValue = data.toString("utf8").replace(/\0+$/, "");
			if (type === "L") overridePath = longValue;
			else overrideLink = longValue;
			continue;
		}

		if (overridePath !== undefined) name = overridePath;
		if (overrideLink !== undefined) linkname = overrideLink;
		overridePath = undefined;
		overrideLink = undefined;

		entries.push({ name, type, mode, linkname, data: Buffer.from(data) });
	}

	return entries;
};

/**
 * Map decoded tar entries to the files under `subdir`, with the top-level
 * archive directory and the `subdir/` prefix stripped from each path. Pure so
 * it can be unit tested. Directory and other non-regular entries are dropped —
 * writing files re-creates their parent directories.
 */
export const selectTemplateFiles = (
	entries: TarEntry[],
	subdir: string,
): TemplateFile[] => {
	const trimmed = subdir.replace(/^\/+|\/+$/g, "");
	const prefix = trimmed ? `${trimmed}/` : "";
	const files: TemplateFile[] = [];
	for (const entry of entries) {
		// codeload wraps everything in a single top-level dir ("<repo>-<ref>/");
		// strip that first segment to get the repo-relative path.
		const slash = entry.name.indexOf("/");
		if (slash === -1) continue;
		const repoPath = entry.name.slice(slash + 1);
		if (!repoPath.startsWith(prefix)) continue;
		const path = repoPath.slice(prefix.length);
		if (path === "") continue;
		if (entry.type === "2") {
			files.push({ kind: "symlink", path, target: entry.linkname });
		} else if (entry.type === "0" || entry.type === "7") {
			files.push({
				kind: "file",
				path,
				bytes: entry.data,
				executable: (entry.mode & 0o111) !== 0,
			});
		}
		// Directories ('5') and any other node types are intentionally skipped.
	}
	return files;
};

export const githubTarballUrl = (
	owner: string,
	repo: string,
	ref: string,
	env: NodeJS.ProcessEnv = process.env,
): string => `${codeloadBase(env)}/${owner}/${repo}/tar.gz/${ref}`;

const friendlyGithubError = (status: number, url: string): Error => {
	if (status === 404) {
		return new Error(
			`GitHub returned 404 for ${url}. The template repo or ref may have moved.`,
		);
	}
	if (status === 403 || status === 429) {
		return new Error(
			`GitHub rate limited the template download (${url}). Set a GITHUB_TOKEN environment variable to raise the limit, then retry.`,
		);
	}
	return new Error(`GitHub returned HTTP ${status} for ${url}.`);
};

export const downloadGithubTarball = async (
	owner: string,
	repo: string,
	ref: string,
	env: NodeJS.ProcessEnv = process.env,
): Promise<Buffer> => {
	const url = githubTarballUrl(owner, repo, ref, env);

	let gzipped: Buffer;
	try {
		const res = await fetch(url, {
			headers: githubRequestHeaders(url, env),
			signal: AbortSignal.timeout(30_000),
		});
		if (!res.ok) throw friendlyGithubError(res.status, url);
		gzipped = Buffer.from(await res.arrayBuffer());
	} catch (err) {
		throw err instanceof Error ? err : new Error(String(err));
	}

	try {
		return Buffer.from(gunzipSync(new Uint8Array(gzipped)));
	} catch (err) {
		throw new Error(
			`Failed to decompress the template archive from ${url}: ${
				err instanceof Error ? err.message : String(err)
			}`,
		);
	}
};

/** Installed files, and the links and secrets of whoever ran the template in place. */
const LOCAL_TEMPLATE_SKIP =
	/^(?:\.git|node_modules|\.neon|\.env(?:\.(?!example$).*)?)$/;

const readLocalTemplate = (root: string): TemplateFile[] => {
	const files: TemplateFile[] = [];
	const walk = (dir: string): void => {
		for (const entry of readdirSync(join(root, dir), {
			withFileTypes: true,
		})) {
			if (LOCAL_TEMPLATE_SKIP.test(entry.name)) continue;
			const path = join(dir, entry.name);
			const source = join(root, path);
			if (entry.isDirectory()) {
				walk(path);
			} else if (entry.isSymbolicLink()) {
				const target = readlinkSync(source);
				if (
					isAbsolute(target) ||
					!resolve(dirname(source), target).startsWith(root + sep)
				) {
					throw new BootstrapInputError(
						"The template has a link that is absolute or leads outside its directory.",
						"TEMPLATE_SOURCE_UNAVAILABLE",
					);
				}
				files.push({ kind: "symlink", path, target });
			} else if (entry.isFile()) {
				files.push({
					kind: "file",
					path,
					bytes: readFileSync(source),
					executable: (statSync(source).mode & 0o111) !== 0,
				});
			}
		}
	};
	try {
		walk("");
	} catch (error) {
		if (error instanceof BootstrapInputError) throw error;
		throw new BootstrapInputError(
			`Can't read the template directory: ${manifestFailure(error)}.`,
			"TEMPLATE_SOURCE_UNAVAILABLE",
		);
	}
	if (files.length === 0) {
		throw new BootstrapInputError(
			"The template directory is empty.",
			"TEMPLATE_SOURCE_UNAVAILABLE",
		);
	}
	return files;
};

export const templateDirName = (template: BootstrapTemplate): string =>
	("path" in template.source
		? basename(template.source.path)
		: template.source.subdir.split("/").pop()) || template.id;

/**
 * Download a template and resolve it to the exact set of files to write. The
 * entire subtree is captured in one tarball request, so the copy is atomically
 * consistent: a push to the template repo mid-download cannot produce a
 * mismatched checkout (unlike fetching a file list and then each blob).
 */
export const downloadTemplate = async (
	template: BootstrapTemplate,
): Promise<TemplateFile[]> => {
	if ("path" in template.source) {
		return readLocalTemplate(template.source.path);
	}
	const { owner, repo, ref, subdir } = template.source;
	const tar = await downloadGithubTarball(owner, repo, ref);
	const files = selectTemplateFiles(parseTar(tar), subdir);
	if (files.length === 0) {
		throw new Error(
			`Template subdirectory "${subdir}" was not found in ${owner}/${repo}@${ref}.`,
		);
	}
	return files;
};

// ---------------------------------------------------------------------------
// Target validation + scaffolding to disk
// ---------------------------------------------------------------------------

/** `agentCode` lets programmatic callers branch without parsing human-readable messages. */
export class BootstrapInputError extends Error {
	readonly agentCode: string;
	constructor(message: string, agentCode: string) {
		super(message);
		this.name = "BootstrapInputError";
		this.agentCode = agentCode;
	}
}

/**
 * Ensure `dir` is safe to scaffold into: it must be missing, or an empty
 * directory (a lone `.git` is ignored so you can scaffold into a freshly
 * `git init`ed folder). `force` allows scaffolding into a non-empty directory,
 * overwriting colliding files. Throws a {@link BootstrapInputError} otherwise.
 */
export const ensureTargetUsable = (dir: string, force: boolean): void => {
	if (!existsSync(dir)) return;
	if (!statSync(dir).isDirectory()) {
		throw new BootstrapInputError(
			`Target ${dir} already exists and is not a directory.`,
			"TARGET_NOT_DIRECTORY",
		);
	}
	const contents = readdirSync(dir).filter((name) => name !== ".git");
	if (contents.length > 0 && !force) {
		throw new BootstrapInputError(
			`Target directory ${dir} is not empty. Use --force to scaffold into it anyway (colliding files will be overwritten), or choose an empty directory.`,
			"TARGET_NOT_EMPTY",
		);
	}
};

const isSymlink = (path: string): boolean => {
	try {
		return lstatSync(path).isSymbolicLink();
	} catch {
		return false;
	}
};

const errnoCode = (err: unknown): string | undefined => {
	if (
		typeof err === "object" &&
		err !== null &&
		"code" in err &&
		typeof err.code === "string"
	) {
		return err.code;
	}
	return undefined;
};

const writeSymlink = (
	dest: string,
	target: string,
	onWarn?: (message: string) => void,
): void => {
	if (isSymlink(dest)) rmSync(dest, { force: true });
	try {
		symlinkSync(target, dest);
	} catch (err) {
		// Windows refuses symlinks without elevated rights / developer mode. The
		// template still works for most tooling if we drop a regular file holding
		// the link target, so we degrade gracefully instead of failing the copy.
		if (errnoCode(err) === "EPERM" || process.platform === "win32") {
			onWarn?.(
				`Could not create symlink ${dest} -> ${target}; wrote it as a regular file instead.`,
			);
			writeFileSync(dest, target);
			return;
		}
		throw err;
	}
};

export type ScaffoldOptions = {
	/** Called for non-fatal warnings (e.g. a symlink that fell back to a file). */
	onWarn?: (message: string) => void;
	/** Runs on the downloaded files before the first one is written. */
	prepare?: (files: TemplateFile[]) => TemplateFile[];
};

/**
 * Download `template` and materialize its files into `targetDir`, creating
 * parent directories, preserving executable bits, and recreating symlinks
 * (with a graceful regular-file fallback on platforms that disallow them).
 * Returns the number of files written. The caller is responsible for any
 * target validation ({@link ensureTargetUsable}) and user-facing progress.
 */
export const scaffoldTemplate = async (
	template: BootstrapTemplate,
	targetDir: string,
	options: ScaffoldOptions = {},
): Promise<number> => {
	const downloaded = await downloadTemplate(template);
	const files = options.prepare?.(downloaded) ?? downloaded;

	mkdirSync(targetDir, { recursive: true });
	for (const file of files) {
		const dest = join(targetDir, file.path);
		mkdirSync(dirname(dest), { recursive: true });
		if (file.kind === "symlink") {
			writeSymlink(dest, file.target, options.onWarn);
		} else {
			writeFileSync(dest, file.bytes);
			if (file.executable) chmodSync(dest, 0o755);
		}
	}
	return files.length;
};
