import {
	type ChildProcess,
	execFile,
	spawn,
	spawnSync,
} from "node:child_process";
import { once } from "node:events";
import {
	existsSync,
	mkdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type {
	FunctionBundlerInput,
	ResolvedFunctionConfig,
} from "@neon/config";
import {
	bundleAsIs,
	describeNativeFinding,
	findUndeclaredNativePackages,
	resolveEsbuildEntry,
} from "@neon/config-runtime";
import { NEON_DEV_FUNCTION_PORTS } from "@neon-internals/env-core/env";
import type { CredentialOutcome } from "@neon-internals/env-core/reuse-secrets";
import chalk from "chalk";
import type yargs from "yargs";
import { isClaimableEnvTarget } from "../claimable/state.js";
import { resolveDevEnv } from "../dev/env.js";
import {
	findConfigFunctionBySource,
	type PlannedFunction,
	resolveFunctionsFromConfig,
} from "../dev/functions.js";
import { resolveWatchInputs } from "../dev/inputs.js";
import {
	defaultDevEnvFiles,
	readEnvFile,
	resolveEnvFilePath,
} from "../env_file.js";
import { log } from "../log.js";
import type { CommonProps } from "../types.js";
import { getCliName } from "../utils/cli_name.js";
import { branchIdResolve } from "../utils/enrichers.js";
import { bundleEntry } from "../utils/esbuild.js";
import { envFlag } from "./config.js";

type DevProps = CommonProps & {
	source?: string;
	port?: number;
	projectId?: string;
	branch?: string;
	id?: string;
	configDir?: string;
	env?: string;
};

export const command = "dev";
export const describe = "Run Neon Functions locally with a dev server";

export const builder = (argv: yargs.Argv) =>
	argv
		.usage("$0 dev [--source <path>] [options]")
		.example(
			"$0 dev --source ./functions/hello.ts",
			"Serve one function on a free port with hot reload",
		)
		.example(
			"$0 dev",
			"Serve every function declared in neon.ts (one dev server each)",
		)
		.example(
			"$0 dev --source ./functions/hello.ts --port 3000",
			"Serve one function on an explicit port (fails if the port is taken)",
		)
		.options({
			source: {
				describe:
					"Path to a single function entry module. Omit to serve every " +
					"function declared in neon.ts.",
				type: "string",
			},
			port: {
				describe:
					"Port to listen on (single-function mode only, with --source). " +
					"Fails if taken. Without it (and without a PORT env var) a free " +
					"port is chosen automatically.",
				type: "number",
			},
			...envFlag,
		})
		.epilogue(
			[
				"",
				"Functions run with the linked branch's Neon env injected, the same set the",
				"deployed runtime gives them: DATABASE_URL, plus Neon Auth, the Data API,",
				"object storage and the AI Gateway where the branch has them. A neon.ts in",
				"this directory decides instead, exactly as it does for `env pull`.",
				"",
				'`functionBaseUrl("<slug>")` from @neon/env returns `http://localhost:<port>` for',
				"each function this process is serving (every neon.ts function, or the matching",
				"slug when `--source` names one), through NEON_DEV_FUNCTION_PORTS, and the",
				"deployed URL on the linked branch for any other slug.",
				"",
				"Before neon.ts is evaluated, `dev` loads the project's .env, then .env.local,",
				"which overrides it, into the environment, so Function env values that read",
				"process.env resolve. A variable already set in the shell wins. `--env <file>`",
				"loads only that file instead. Functions inherit every loaded variable.",
				"",
				"`dev` reuses the branch credential behind the AI Gateway and object storage from",
				"the file `env pull` writes, and never writes to it. With no such file it issues a",
				"credential on every start, so run `env pull` once if you restart often.",
			].join("\n"),
		)
		.strict();

/**
 * The resolver context for a `neon dev` run.
 *
 * Two things here are what make local dev match the deployed runtime, which injects a
 * branch's whole env into a function:
 *
 * - **The AI Gateway is asked for**, like `env pull` does, because nothing can detect it.
 *   Without this, a function that works deployed fails locally with no `NEON_AI_GATEWAY_*`,
 *   which is exactly the difference `dev` exists to eliminate.
 * - **The local dotenv file is layered in**, so the branch credential behind the gateway and
 *   object storage is *reused* rather than re-minted. `dev` writes no file of its own, so
 *   without a source of persisted secrets every start would mint a credential and leave the
 *   last one live — one orphan per restart. `neon-env run` already reads the file for this
 *   reason; `dev` was the one that didn't.
 */
export const devEnvContext = (
	props: Pick<DevProps, "projectId" | "apiKey" | "apiHost" | "configDir"> & {
		contextFile?: string;
	},
	branchId: string | undefined,
	cwd: string,
	baseEnv: NodeJS.ProcessEnv = process.env,
) => {
	const location = {
		cwd,
		...(props.contextFile ? { contextFile: props.contextFile } : {}),
	};
	const envFile = resolveEnvFilePath(location);
	return {
		...location,
		implyAiGateway: true,
		env: {
			...baseEnv,
			...(existsSync(envFile) ? readEnvFile(envFile) : {}),
		},
		...(props.projectId ? { projectId: props.projectId } : {}),
		...(branchId ? { branchId } : {}),
		...(props.apiKey ? { apiKey: props.apiKey } : {}),
		...(props.apiHost ? { apiHost: props.apiHost } : {}),
		...(isClaimableEnvTarget({
			apiHost: props.apiHost,
			contextFile: props.contextFile ?? "",
			configDir: props.configDir ?? "",
		})
			? { claimable: true }
			: {}),
	};
};

/**
 * Say when this run obtained credential secrets it did not already hold.
 *
 * `dev` writes no file. With platform defaults, each start re-reveals the same secrets until
 * `env pull` persists them. In a region with no defaults, each start mints another credential
 * and cannot revoke the last one. The note names the one action that stops either loop.
 */
export const reportDevCredential = (
	credential: CredentialOutcome | undefined,
) => {
	if (!credential?.issued) return;
	if (credential.revoked.length > 0) {
		log.info(
			"Wrote credential secrets — %s changed. Revoked the leftover it replaced (%s).",
			credential.keys.join(", "),
			credential.revoked.join(", "),
		);
		return;
	}
	log.warning(
		"Resolved credential secrets for this run (%s) without writing them to a file. " +
			`Run \`${getCliName()} env pull\` once so restarts reuse them instead of ` +
			"revealing or minting again.",
		credential.keys.join(", "),
	);
};

export const handler = async (props: DevProps): Promise<void> => {
	// Captured before the dotenv files load. Credential reuse keeps reading only the file
	// `env pull` writes: mixing in .env.local could pair a pulled AWS_ACCESS_KEY_ID with a
	// stale secret. Port selection reads PORT from it too.
	const shellEnv = captureShellEnv();
	const envFiles = formatEnvFiles(
		loadDevEnvFiles(props, process.cwd()),
		process.cwd(),
	);

	if (props.source !== undefined) {
		await runSingleSource(props, shellEnv, envFiles);
		return;
	}

	// No --source: --port has no single target to bind, so reject it explicitly
	// rather than silently ignoring it.
	if (props.port !== undefined) {
		throw new Error(
			"--port can only be used with --source. To set ports for the functions " +
				"in neon.ts, give each one a `dev.port` in its config.",
		);
	}

	await runFromConfig(props, shellEnv, envFiles);
};

/**
 * Copy of the shell env before any dotenv file loads. PORT is read through `process.env`,
 * which is case-insensitive on Windows, so a shell `Port` still sets the port. Exported for
 * unit testing.
 */
export const captureShellEnv = (): NodeJS.ProcessEnv => ({
	...process.env,
	PORT: process.env.PORT,
});

/** A dotenv file `neon dev` loaded, and the keys it set (keys from the shell are skipped). */
export type LoadedEnvFile = { path: string; applied: string[] };

/**
 * Load dotenv files into process.env before neon.ts is evaluated: `--env <file>` alone
 * (relative to cwd), else the project's {@link defaultDevEnvFiles}. A later file overrides
 * an earlier one; a key set before loading (the shell) is never overridden.
 */
export const loadDevEnvFiles = (
	props: Pick<DevProps, "env" | "contextFile">,
	cwd: string,
): LoadedEnvFile[] => {
	const files = props.env
		? [resolve(cwd, props.env)]
		: defaultDevEnvFiles({
				cwd,
				...(props.contextFile
					? { contextFile: props.contextFile }
					: {}),
			});
	// Windows env var names are case-insensitive, so `Token` in the shell blocks `TOKEN`.
	const name = (key: string) =>
		process.platform === "win32" ? key.toUpperCase() : key;
	const preset = new Set(
		Object.keys(process.env)
			.filter((key) => process.env[key] !== undefined)
			.map(name),
	);
	return files.map((path) => {
		const applied: string[] = [];
		for (const [key, value] of Object.entries(readEnvFile(path))) {
			if (preset.has(name(key))) continue;
			process.env[key] = value;
			applied.push(key);
		}
		return { path, applied };
	});
};

/**
 * The banner's account of the dotenv files, in load order, e.g.
 * `.env.local (4 vars) → .env (2 vars)`. Counts are the keys each file set. Exported for
 * unit testing.
 */
export const formatEnvFiles = (files: LoadedEnvFile[], cwd: string): string => {
	if (files.length === 0) return "none (no .env.local or .env)";
	return files
		.map(({ path, applied }) => {
			const count = `${applied.length} var${applied.length === 1 ? "" : "s"}`;
			return `${relative(cwd, path) || path} (${count})`;
		})
		.join(" → ");
};

/** Single-function mode: serve exactly the `--source` path (legacy behavior). */
const runSingleSource = async (
	props: DevProps,
	shellEnv: NodeJS.ProcessEnv,
	envFiles: string,
): Promise<void> => {
	const source = resolve(process.cwd(), props.source as string);
	if (!existsSync(source)) {
		throw new Error(`Source file not found: ${source}`);
	}

	const branchId = await resolveBranchId(props);
	const {
		vars: neonEnv,
		skipped,
		credential,
	} = await resolveDevEnv(
		devEnvContext(props, branchId, process.cwd(), shellEnv),
	);
	reportDevCredential(credential);

	const match = await findConfigFunctionBySource(
		process.cwd(),
		source,
		props.contextFile,
	);
	const { overlay, port } = await sourceFunctionUrlOverlay(
		match,
		props.port,
		shellEnv,
	);

	const unit: ServedUnit = {
		slug: null,
		source,
		bundleDir: devBundleDir(process.cwd()),
		childEnv: buildChildEnv(
			{ ...neonEnv, ...match?.declaredEnv, ...overlay },
			port,
			match?.unsetEnv,
		),
		label: null,
		envSummary: {
			neon: Object.keys(neonEnv),
			fn: Object.keys(match?.declaredEnv ?? {}),
		},
	};

	// No config reload in single-source mode: there's exactly one file to serve, and
	// nothing to add or remove. neon.ts hot-reload is config-mode only.
	await runSupervisor([unit], {
		envFiles,
		...(skipped ? { envNote: skipped.reason } : {}),
	});
};

/**
 * Multi-function mode: serve every function declared in neon.ts. Requires a neon.ts
 * (there is no single source to fall back on), one dev server per function.
 */
const runFromConfig = async (
	props: DevProps,
	shellEnv: NodeJS.ProcessEnv,
	envFiles: string,
): Promise<void> => {
	const branchId = await resolveBranchId(props);
	const resolved = await resolveFunctionsFromConfig(
		process.cwd(),
		undefined,
		props.contextFile,
	);

	if (resolved === null) {
		throw new Error(
			"No --source given and no neon.ts found. Pass --source <path> to run a " +
				"single function, or add a neon.ts that declares functions under " +
				"`functions`.",
		);
	}
	const { configPath, functions } = resolved;
	if (functions.length === 0) {
		throw new Error(
			"neon.ts has no functions to serve. Add at least one under " +
				"`functions`, or pass --source <path>.",
		);
	}

	const {
		vars: neonEnv,
		skipped,
		credential,
	} = await resolveDevEnv(
		devEnvContext(props, branchId, process.cwd(), shellEnv),
	);
	reportDevCredential(credential);

	const units = await planFunctionsToUnits(
		functions,
		neonEnv,
		DEFAULT_PORT_BASE,
	);

	// Re-derive the units from neon.ts on demand so the config watcher can hot-add/remove
	// functions without restarting the whole set. searchBase starts pickFreePort above
	// ports live units are already serving.
	const replan: Replan = async (searchBase, keepPorts) => {
		const re = await resolveFunctionsFromConfig(
			process.cwd(),
			undefined,
			props.contextFile,
		);
		if (re === null) return null;
		return planFunctionsToUnits(
			re.functions,
			neonEnv,
			searchBase,
			keepPorts,
		);
	};

	await runSupervisor(units, {
		reload: { configPath, replan },
		envFiles,
		...(skipped ? { envNote: skipped.reason } : {}),
	});
};

/** Re-resolve neon.ts into units, searching ports from `searchBase`. `null` if neon.ts vanished. */
type Replan = (
	searchBase: number,
	keepPorts: ReadonlyMap<string, number>,
) => Promise<ServedUnit[] | null>;

/** Extra wiring the supervisor needs to hot-reload neon.ts (config mode only). */
type ConfigReload = {
	configPath: string;
	replan: Replan;
};

/** Options for {@link runSupervisor}. */
type SupervisorOptions = {
	/** Present in config mode: lets the supervisor watch neon.ts and reconcile the unit set. */
	reload?: ConfigReload;
	/**
	 * A calm, one-line reason shown in the banner when no Neon branch env could be injected
	 * (e.g. not linked). Functions still run; this just explains the absence of DATABASE_URL.
	 */
	envNote?: string;
	/** Which dotenv files were loaded, in order, from {@link formatEnvFiles}. */
	envFiles?: string;
};

/** Ports are chosen before spawn so every sibling's localhost URL can be overlaid. */
export const planFunctionsToUnits = async (
	functions: PlannedFunction[],
	neonEnv: Record<string, string>,
	searchBase: number,
	keepPorts: ReadonlyMap<string, number> = new Map(),
): Promise<ServedUnit[]> => {
	const reserved = new Set<number>();
	const portBySlug = new Map<string, number>();
	for (const fn of functions) {
		if (fn.port === undefined) continue;
		portBySlug.set(fn.slug, fn.port);
		reserved.add(fn.port);
	}
	for (const fn of functions) {
		if (portBySlug.has(fn.slug)) continue;
		const kept = keepPorts.get(fn.slug);
		if (kept !== undefined && !reserved.has(kept)) {
			portBySlug.set(fn.slug, kept);
			reserved.add(kept);
		}
	}
	let searchOffset = 0;
	for (const fn of functions) {
		if (portBySlug.has(fn.slug)) continue;
		const port = await pickFreePort(searchBase + searchOffset, reserved);
		portBySlug.set(fn.slug, port);
		reserved.add(port);
		searchOffset = port - searchBase + 1;
	}
	const assigned = functions.map((fn) => {
		const port = portBySlug.get(fn.slug);
		if (port === undefined) {
			throw new Error(`planFunctionsToUnits: no port for ${fn.slug}`);
		}
		return { fn, port };
	});
	const overlay = localFunctionPortsEnv(
		assigned.map(({ fn, port }) => ({ slug: fn.slug, port })),
	);
	const branchEnv = { ...neonEnv, ...overlay };
	return assigned.map(({ fn, port }) =>
		plannedToUnit(fn, branchEnv, { mode: "explicit", port }, overlay),
	);
};

/**
 * The ports of the functions `neon dev` is serving, which `functionBaseUrl` reads so
 * siblings call each other on localhost instead of the deployed compute host.
 */
export const localFunctionPortsEnv = (
	functions: ReadonlyArray<{ slug: string; port: number }>,
): Record<string, string> => ({
	[NEON_DEV_FUNCTION_PORTS]: JSON.stringify(
		Object.fromEntries(functions.map((fn) => [fn.slug, fn.port])),
	),
});

/**
 * `--source` serves one file. If that file is a neon.ts function, rewrite only that
 * slug to localhost — this process is not listening for the others.
 */
export const sourceFunctionUrlOverlay = async (
	match: PlannedFunction | undefined,
	cliPort: number | undefined,
	shellEnv: NodeJS.ProcessEnv = process.env,
): Promise<{ overlay: Record<string, string>; port: PortSpec }> => {
	const portSpec = portFromProps(cliPort, shellEnv);
	if (match === undefined) {
		return { overlay: {}, port: portSpec };
	}
	const port =
		portSpec.mode === "explicit"
			? portSpec.port
			: (match.port ?? (await pickFreePort(portSpec.from)));
	return {
		overlay: localFunctionPortsEnv([{ slug: match.slug, port }]),
		port: { mode: "explicit", port },
	};
};

const pickFreePort = (
	from: number,
	reserved: ReadonlySet<number> = new Set(),
): Promise<number> =>
	new Promise((resolvePort, reject) => {
		const tryPort = (port: number): void => {
			if (port > 65535) {
				reject(new Error(`No free port at or above ${from}`));
				return;
			}
			if (reserved.has(port)) {
				tryPort(port + 1);
				return;
			}
			const server = createServer();
			server.once("error", (err: NodeJS.ErrnoException) => {
				if (err.code === "EADDRINUSE") {
					tryPort(port + 1);
					return;
				}
				reject(err);
			});
			server.listen(port, "127.0.0.1", () => {
				const addr = server.address();
				const bound =
					typeof addr === "object" && addr !== null
						? addr.port
						: port;
				server.close((closeErr) => {
					if (closeErr) reject(closeErr);
					else resolvePort(bound);
				});
			});
		};
		tryPort(from);
	});

/**
 * Resolve the selected branch id from props, if any. Best-effort: a failure here only
 * means env injection is skipped, so it never throws.
 */
const resolveBranchId = async (
	props: DevProps,
): Promise<string | undefined> => {
	if (!props.apiClient || !props.projectId) return undefined;
	const branch = props.branch ?? props.id;
	if (!branch) return undefined;
	try {
		return await branchIdResolve({
			branch,
			apiClient: props.apiClient,
			projectId: props.projectId,
		});
	} catch (err) {
		log.debug(
			"dev: could not resolve branch id: %s",
			err instanceof Error ? err.message : String(err),
		);
		return undefined;
	}
};

const DEFAULT_PORT_BASE = 8787;

type PortSpec =
	// Bind exactly this port (fail if taken) via NEON_DEV_PORT.
	| { mode: "explicit"; port: number }
	// Search upward from `from` via NEON_DEV_PORT_BASE.
	| { mode: "search"; from: number };

const portFromProps = (
	port: number | undefined,
	shellEnv: NodeJS.ProcessEnv,
): PortSpec => {
	if (port !== undefined) return { mode: "explicit", port };
	if (shellEnv.PORT !== undefined && shellEnv.PORT !== "") {
		return { mode: "explicit", port: Number(shellEnv.PORT) };
	}
	return { mode: "search", from: DEFAULT_PORT_BASE };
};

/**
 * Where a locally-served function's bundle is written.
 *
 * The location inside the project's own `node_modules` is load-bearing, not a tidiness
 * choice. A function's `externalPackages` are left unbundled, and Node resolves an unbundled
 * import by walking up from the importing file — so from here it reaches the project's real
 * `node_modules` and finds them, at the host architecture that can actually run locally.
 * Moving this directory anywhere outside `node_modules` breaks `neon dev` for those
 * functions with a `Cannot find module`, so the path is pinned by a test.
 */
export const devBundleDir = (cwd: string, slug?: string): string =>
	slug === undefined
		? join(cwd, "node_modules", ".neon-dev")
		: join(cwd, "node_modules", ".neon-dev", slug);

/**
 * Translate a {@link PlannedFunction} into a {@link ServedUnit}. The bind port is
 * already chosen by the caller so sibling localhost URLs can be overlaid first.
 * Per-function neon.ts env layers over the shared branch env.
 */
const plannedToUnit = (
	fn: PlannedFunction,
	branchEnv: Record<string, string>,
	port: PortSpec,
	overlay: Record<string, string> = {},
): ServedUnit => {
	const childEnv = buildChildEnv(
		{ ...branchEnv, ...fn.env },
		port,
		fn.unsetEnv,
	);
	return {
		slug: fn.slug,
		source: fn.source,
		bundleDir: devBundleDir(process.cwd(), fn.slug),
		childEnv,
		label: fn.slug,
		envSummary: { neon: Object.keys(branchEnv), fn: Object.keys(fn.env) },
		...(fn.externalPackages
			? { externalPackages: fn.externalPackages }
			: {}),
		...(fn.bundler !== undefined ? { bundler: fn.bundler } : {}),
		configKey: JSON.stringify({
			source: fn.source,
			port: fn.port ?? null,
			env: fn.env,
			unsetEnv: fn.unsetEnv ?? null,
			overlay,
			externalPackages: fn.externalPackages ?? null,
			bundler:
				typeof fn.bundler === "function"
					? "custom"
					: (fn.bundler ?? null),
		}),
	};
};

/**
 * Build a child's env. Neon vars layer over the inherited environment (so the branch's
 * DATABASE_URL wins over a stale inherited value); a function that loads its own `.env`
 * at runtime still overrides them. The port spec is encoded for the runtime via
 * NEON_DEV_PORT (explicit) or NEON_DEV_PORT_BASE (search). An inherited
 * NEON_DEV_FUNCTION_PORTS names another process's ports, so only this one's applies.
 */
const buildChildEnv = (
	neonEnv: Record<string, string>,
	port: PortSpec,
	unset: readonly string[] = [],
): NodeJS.ProcessEnv => {
	const inherited: NodeJS.ProcessEnv = { ...process.env };
	delete inherited[NEON_DEV_FUNCTION_PORTS];
	const env: NodeJS.ProcessEnv = { ...inherited, ...neonEnv };
	// An empty declared value counts as unset, as it does on deploy.
	for (const key of unset) delete env[key];
	delete env.NEON_DEV_PORT;
	delete env.NEON_DEV_PORT_BASE;
	if (port.mode === "explicit") {
		env.NEON_DEV_PORT = String(port.port);
	} else if (port.mode === "search") {
		env.NEON_DEV_PORT_BASE = String(port.from);
	}
	return env;
};

/**
 * One function being served locally. `slug`/`label` are null in single-source mode
 * (one unnamed server).
 */
export type ServedUnit = {
	slug: string | null;
	source: string;
	/**
	 * Packages to leave unbundled, from the function's `neon.ts` `externalPackages`. Absent
	 * in single-source mode (`--source` has no policy to read it from).
	 */
	externalPackages?: string[];
	bundler?: FunctionBundlerInput;
	bundleDir: string;
	childEnv: NodeJS.ProcessEnv;
	label: string | null;
	/**
	 * Signature of the function's neon.ts config plus sibling localhost URLs, used by
	 * the config reconciler. Absent in single-source mode (no reconcile there).
	 */
	configKey?: string;
	/**
	 * The env-var *names* injected into this unit, split by origin, for a transparent dev
	 * banner: `neon` are the Neon branch vars (DATABASE_URL, …), `fn` are the keys from this
	 * function's `neon.ts` `env` block. Values are intentionally omitted (secrets).
	 */
	envSummary?: { neon: string[]; fn: string[] };
};

export type RunningUnit = {
	unit: ServedUnit;
	child: ChildProcess | null;
	boundPort: number | null;
	everReady: boolean;
	restartTimer: NodeJS.Timeout | null;
	watcher: Watcher | null;
	status: "starting" | "ready" | "error";
};

const READY_PATTERN = /neon-dev:ready (\d+)/;

/**
 * Supervise one or more {@link ServedUnit}s: bundle + start each in its own child, watch
 * its inputs for hot reload, and tear everything down cleanly on shutdown. Units are
 * independent — one crashing or failing to start does not stop the others (it is shown
 * as errored and recovered on the next edit). A single SIGINT, SIGTERM or SIGHUP shuts them
 * down, tree-killing each child so no descendant it spawned is orphaned.
 *
 * In config mode, `reload` lets the supervisor watch `neon.ts` and reconcile the live set
 * of units when it changes: a newly-declared function is hot-added (its own child, watcher,
 * and port) and a removed one is torn down — all without disturbing the functions that
 * stayed the same. A function whose config (env/port/source) changed is restarted
 * in place; siblings are untouched.
 */
const runSupervisor = async (
	units: ServedUnit[],
	options: SupervisorOptions = {},
): Promise<void> => {
	const { reload, envNote, envFiles } = options;

	const runtimePath = resolveRuntimePath();
	const controller = new AbortController();
	const { signal } = controller;

	const running: RunningUnit[] = units.map(makeRunningUnit);
	// A reload and shutdown can both be waiting for the same process group.
	const stopping = new Map<ChildProcess, Promise<void>>();
	const stopChild = (child: ChildProcess): Promise<void> => {
		const pending = stopping.get(child);
		if (pending) return pending;
		const done = killTree(child).finally(() => stopping.delete(child));
		stopping.set(child, done);
		return done;
	};

	// Startup follows the current build of each unit. Cleanup also waits for
	// superseded custom builds, which can still hold the event loop open.
	const builds = new Set<Promise<void>>();
	let resolveStartup: (() => void) | undefined;
	const started = new Promise<void>((resolve) => {
		resolveStartup = resolve;
	});
	const trackBuild = async (work: Promise<void>) => {
		builds.add(work);
		try {
			await work;
			if (resolveStartup && running.every((r) => r.status !== "starting"))
				resolveStartup();
		} catch (err) {
			fail(err);
		} finally {
			builds.delete(work);
		}
	};

	const bundleAndStart = async (r: RunningUnit): Promise<void> => {
		const { unit, watcher, restartTimer } = r;
		if (!watcher) return;
		const current = () =>
			!signal.aborted &&
			r.unit === unit &&
			r.watcher === watcher &&
			r.restartTimer === restartTimer;
		let bundlePath: string;
		try {
			const files = await buildBundle(unit);
			// Every reload shares the directory the live Function reads at request time.
			if (!current()) return;
			bundlePath = writeBundleFiles(unit.bundleDir, files);
		} catch (err) {
			if (!current()) return;
			r.status = "error";
			logUnit(
				r.unit,
				chalk.red("bundle failed: ") +
					(err instanceof Error ? err.message : String(err)),
			);
			return;
		}

		await watcher.sync(current);
		if (!current()) return;
		const next = spawnChild(unit, runtimePath, bundlePath);
		r.child = next;

		const ready = waitForReady(next);
		pipeChildOutput(next, r.unit.label);

		next.once("exit", (code, exitSignal) => {
			// If the runtime crashed, reap its group now, before its PID can be reused.
			if (process.platform !== "win32" && !stopping.has(next))
				forceKill(next);
			if (!current() || r.child !== next) return;
			r.status = "error";
			if (exitSignal) {
				log.debug(
					"runtime for %s exited via %s",
					r.unit.slug ?? "(source)",
					exitSignal,
				);
				return;
			}
			if (code && code !== 0 && r.everReady) {
				logUnit(
					r.unit,
					chalk.red(
						`exited with code ${code} (waiting for a change)`,
					),
				);
			}
		});

		const port = await ready;
		if (!current() || r.child !== next) return;
		if (
			port === null ||
			next.exitCode !== null ||
			next.signalCode !== null
		) {
			r.status = "error";
			return;
		}
		r.boundPort = port;
		r.everReady = true;
		r.status = "ready";
		if (restartTimer && !resolveStartup)
			logUnit(unit, chalk.green("ready") + ` ${urlFor(port)}`);
	};

	const restart = (r: RunningUnit): void => {
		if (signal.aborted || !r.watcher) return;
		if (r.restartTimer) clearTimeout(r.restartTimer);
		r.status = "starting";
		const timer = setTimeout(() => {
			const rebuild = async () => {
				logUnit(r.unit, chalk.dim("change detected, restarting…"));
				if (r.child) await stopChild(r.child);
				if (signal.aborted || r.restartTimer !== timer) return;
				await bundleAndStart(r);
			};
			void trackBuild(rebuild());
		}, 150);
		r.restartTimer = timer;
	};

	// Bring a unit fully online: create its source watcher (before the first bundle so
	// bundleAndStart can sync the watch set on every run) then bundle + spawn it.
	const startUnit = async (r: RunningUnit): Promise<void> => {
		const watcher = await startWatcher(r.unit, () => {
			restart(r);
		});
		if (signal.aborted) return watcher.close();
		r.watcher = watcher;
		await bundleAndStart(r);
	};

	// Tear a unit down completely: stop its restart timer + watcher, reap its child tree, and
	// remove its bundle dir. Used both on shutdown and when neon.ts drops a function.
	const stopUnit = async (r: RunningUnit): Promise<void> => {
		if (r.restartTimer) clearTimeout(r.restartTimer);
		r.restartTimer = null;
		const watcher = r.watcher;
		r.watcher = null;
		await Promise.all([r.child && stopChild(r.child), watcher?.close()]);
		rmSync(r.unit.bundleDir, { recursive: true, force: true });
	};

	// Config mode only: watch neon.ts and reconcile the live unit set when it changes.
	// Reconciles are serialized: a burst of saves (editor write-then-format) must not run
	// overlapping diffs against the mutating `running` array. A trailing run coalesces the
	// burst and picks up the latest config.
	let inFlight: Promise<void> | null = null;
	const watchConfig = async (): Promise<Watcher | undefined> => {
		if (!reload) return;
		const ops: ReconcileOps = {
			isShuttingDown: () => signal.aborted,
			startUnit,
			stopUnit,
			restartUnit: restart,
		};
		let pending = false;
		const drive = (): void => {
			if (inFlight) {
				pending = true;
				return;
			}
			inFlight = (async () => {
				do {
					pending = false;
					await reconcileOnce(running, reload.replan, ops);
				} while (pending && !signal.aborted);
			})()
				.catch(fail)
				.finally(() => {
					inFlight = null;
				});
		};
		return startConfigWatcher(reload.configPath, drive);
	};

	let deadline: NodeJS.Timeout | undefined;
	let failure: Error | undefined;
	const shutdown = () => {
		if (signal.aborted) return;
		deadline = setTimeout(() => {
			// Forced exit bypasses the CLI's normal error handler.
			if (failure) log.error(failure.message);
			process.exit(1);
		}, 3000);
		controller.abort();
	};
	const fail = (err: unknown) => {
		failure ??= err instanceof Error ? err : new Error(String(err));
		shutdown();
	};
	const forceStop = () => {
		for (const { child } of running) {
			if (
				child &&
				(stopping.has(child) ||
					(child.exitCode === null && child.signalCode === null))
			)
				forceKill(child);
		}
	};
	const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
	const stopped = once(signal, "abort");
	for (const name of signals) process.on(name, shutdown);
	process.once("exit", forceStop);
	let configWatcher: Watcher | undefined;
	let cleanup: PromiseSettledResult<unknown>[];
	try {
		for (const r of running) void trackBuild(startUnit(r));
		await Promise.race([started, stopped]);
		resolveStartup = undefined;
		if (!signal.aborted) {
			if (running.every((r) => r.status === "error")) {
				throw new Error(
					"No function started. See the output above for details.",
				);
			}
			printBanner(running, envNote, envFiles);
			configWatcher = await watchConfig();
			await stopped;
		}
	} catch (err) {
		fail(err);
	} finally {
		shutdown();
		try {
			cleanup = await Promise.allSettled([
				...running.map(stopUnit),
				...stopping.values(),
				configWatcher?.close(),
				...builds,
				inFlight,
			]);
		} finally {
			clearTimeout(deadline);
			process.off("exit", forceStop);
			for (const name of signals) process.off(name, shutdown);
		}
	}
	if (failure) throw failure;
	for (const result of cleanup) {
		if (result.status === "rejected") throw result.reason;
	}
	log.info(chalk.dim("Stopped the dev server."));
};

const makeRunningUnit = (unit: ServedUnit): RunningUnit => ({
	unit,
	child: null,
	boundPort: null,
	everReady: false,
	restartTimer: null,
	watcher: null,
	status: "starting",
});

/** Lifecycle hooks the reconciler drives, supplied by {@link runSupervisor}. */
type ReconcileOps = {
	isShuttingDown: () => boolean;
	startUnit: (r: RunningUnit) => Promise<void>;
	stopUnit: (r: RunningUnit) => Promise<void>;
	restartUnit: (r: RunningUnit) => void;
};

/**
 * The converging actions of one reconcile, computed by the pure {@link diffUnits} and then
 * carried out by {@link reconcileOnce}. Splitting the decision from the side effects keeps
 * the slug-diff logic testable without spawning real children.
 */
export type ReconcilePlan = {
	/** Live units whose slug disappeared from neon.ts — torn down. */
	remove: RunningUnit[];
	/** Live units whose function config changed — restarted in place (kept, not replaced). */
	restart: RunningUnit[];
	/** Units for slugs newly declared in neon.ts — hot-added. */
	add: ServedUnit[];
};

/**
 * Pure slug-keyed diff of the live units against the freshly-resolved desired set:
 *   - a slug present now but not before → **add** (new child + watcher + port),
 *   - a slug gone from neon.ts → **remove** (torn down),
 *   - a slug whose config (source/port/env) changed → **restart** in place,
 *   - an unchanged slug → left out of the plan entirely (never touched).
 * Functions that stayed the same never die, so an edit that only adds a function is
 * non-disruptive. `desired === null` (neon.ts deleted) is treated as "no functions".
 */
export const diffUnits = (
	running: RunningUnit[],
	desired: ServedUnit[] | null,
): ReconcilePlan => {
	const desiredBySlug = new Map<string, ServedUnit>();
	for (const u of desired ?? []) {
		if (u.slug !== null) desiredBySlug.set(u.slug, u);
	}
	const runningBySlug = new Map<string, RunningUnit>();
	for (const r of running) {
		if (r.unit.slug !== null) runningBySlug.set(r.unit.slug, r);
	}

	const plan: ReconcilePlan = { remove: [], restart: [], add: [] };

	for (const [slug, r] of runningBySlug) {
		if (!desiredBySlug.has(slug)) plan.remove.push(r);
	}
	for (const [slug, want] of desiredBySlug) {
		const r = runningBySlug.get(slug);
		if (r) {
			if (r.unit.configKey !== want.configKey) {
				r.unit = want;
				plan.restart.push(r);
			}
		} else {
			plan.add.push(want);
		}
	}
	return plan;
};

/**
 * Run one reconcile: re-resolve neon.ts (ignoring the change with a clear message if it no
 * longer loads), {@link diffUnits} against the live set, then apply the plan — tearing down
 * removed functions, restarting changed ones in place, and hot-adding new ones. Mutates
 * `running` in place so the surrounding supervisor sees the converged set.
 */
const reconcileOnce = async (
	running: RunningUnit[],
	replan: Replan,
	ops: ReconcileOps,
): Promise<void> => {
	if (ops.isShuttingDown()) return;

	let desired: ServedUnit[] | null;
	try {
		desired = await replan(
			nextSearchBase(running),
			keepPortsFromRunning(running),
		);
	} catch (err) {
		log.warning(
			"neon.ts change ignored: " +
				(err instanceof Error ? err.message : String(err)) +
				chalk.dim(" (fix it and save again)"),
		);
		return;
	}
	if (ops.isShuttingDown()) return;

	const plan = diffUnits(running, desired);

	for (const r of plan.remove) {
		logUnit(r.unit, chalk.dim("removed from neon.ts, stopping…"));
		await ops.stopUnit(r);
		const idx = running.indexOf(r);
		if (idx !== -1) running.splice(idx, 1);
	}

	if (ops.isShuttingDown()) return;
	for (const r of plan.restart) ops.restartUnit(r);

	if (plan.add.length > 0) {
		const added = plan.add.map((unit) => {
			const r = makeRunningUnit(unit);
			running.push(r);
			logUnit(unit, chalk.dim("added in neon.ts, starting…"));
			return r;
		});
		await Promise.all(added.map((r) => ops.startUnit(r)));
		if (ops.isShuttingDown()) return;
		for (const r of added) {
			if (r.status === "ready" && !r.restartTimer) {
				const env = formatEnvSummary(r.unit.envSummary);
				logUnit(
					r.unit,
					chalk.green("ready") +
						` ${urlFor(r.boundPort)}` +
						(env ? chalk.dim(`  ${env}`) : ""),
				);
			}
		}
	}
};

const keepPortsFromRunning = (running: RunningUnit[]): Map<string, number> => {
	const keep = new Map<string, number>();
	for (const r of running) {
		if (r.unit.slug === null) continue;
		const bound = r.boundPort;
		if (bound !== null) {
			keep.set(r.unit.slug, bound);
			continue;
		}
		const pending = Number(r.unit.childEnv.NEON_DEV_PORT);
		if (Number.isFinite(pending) && pending > 0) {
			keep.set(r.unit.slug, pending);
		}
	}
	return keep;
};

/**
 * Start pickFreePort above every port live units already bound, so a hot-added
 * function is not probed on a port a sibling is serving.
 */
const nextSearchBase = (running: RunningUnit[]): number => {
	let max = DEFAULT_PORT_BASE - 1;
	for (const r of running) {
		if (r.boundPort !== null && r.boundPort > max) max = r.boundPort;
	}
	return max + 1;
};

/**
 * Spawn the child for a unit: the bundled output run directly under `node`.
 *
 * Spawned detached (own process group) so killTree can reap the whole group.
 */
const spawnChild = (
	unit: ServedUnit,
	runtimePath: string,
	bundlePath: string,
): ChildProcess => {
	return spawn(process.execPath, [runtimePath, bundlePath], {
		stdio: ["ignore", "pipe", "pipe"],
		env: unit.childEnv,
		detached: true,
	});
};

/**
 * Findings already reported for a served unit, so an advisory that cannot change between
 * saves is not reprinted on every one. A dev session on a project with a standing false
 * positive would otherwise repeat the whole block for its lifetime.
 */
const reportedFindings = new Map<string, string>();

const buildBundle = async ({
	source,
	externalPackages,
	slug,
	bundler,
}: ServedUnit): Promise<Record<string, Uint8Array>> => {
	const label = slug ?? undefined;
	if (bundler !== undefined && bundler !== "esbuild") {
		return bundleForDev(source, label, bundler);
	}

	const entry = await resolveEsbuildEntry(source);
	// Left unbundled only. `bundleDir` sits inside the project's node_modules, so an
	// externalized package resolves from the real tree at the host architecture — no install
	// or copy is needed or wanted locally, whatever `includeFiles` says for a deploy.
	const { files, metafile, warnings } = await bundleEntry(entry, {
		...(externalPackages ? { externalPackages } : {}),
	});
	for (const warning of warnings) log.warning(warning);

	// Local runs resolve native packages from the real tree, so a missing declaration is
	// invisible until deploy. Reporting it here is the only signal before then.
	const findings = findUndeclaredNativePackages({
		metafile,
		declared: externalPackages ?? [],
		projectDir: dirname(entry),
	});
	const signature = findings.map((f) => f.name).join(",");
	if (reportedFindings.get(source) !== signature) {
		reportedFindings.set(source, signature);
		for (const finding of findings) {
			log.warning(
				describeNativeFinding(label ?? basename(source), finding),
			);
		}
	}

	return files;
};

const bundleForDev = async (
	source: string,
	label: string | undefined,
	bundler: Exclude<FunctionBundlerInput, "esbuild">,
): Promise<Record<string, Uint8Array>> => {
	const fn: ResolvedFunctionConfig = {
		slug: label ?? basename(source),
		name: label ?? basename(source),
		source,
		env: {},
		runtime: "nodejs24",
		bundler,
	};
	return bundler === "none" ? bundleAsIs(fn) : bundler(fn);
};

const writeBundleFiles = (
	bundleDir: string,
	files: Record<string, Uint8Array>,
): string => {
	// Deleted prebuilt files must not remain importable after a rebuild.
	rmSync(bundleDir, { recursive: true, force: true });
	mkdirSync(bundleDir, { recursive: true });
	for (const [name, contents] of Object.entries(files)) {
		const dest = join(bundleDir, name);
		mkdirSync(dirname(dest), { recursive: true });
		writeFileSync(dest, contents);
	}
	const entry = ["index.mjs", "index.js"].find((name) => name in files);
	return join(bundleDir, entry ?? "index.mjs");
};

const urlFor = (port: number | null): string =>
	port === null ? chalk.red("not running") : `http://localhost:${port}`;

const waitForReady = (child: ChildProcess): Promise<number | null> =>
	new Promise<number | null>((resolveReady) => {
		let settled = false;
		let buffer = "";
		const onData = (chunk: Buffer): void => {
			buffer += chunk.toString();
			const match = READY_PATTERN.exec(buffer);
			if (match && !settled) {
				settled = true;
				child.stdout?.off("data", onData);
				resolveReady(Number(match[1]));
			}
		};
		child.stdout?.on("data", onData);
		child.once("exit", () => {
			if (!settled) {
				settled = true;
				resolveReady(null);
			}
		});
	});

/**
 * Forward the child's stdout/stderr to the parent, swallowing the machine-readable
 * `neon-dev:ready` line. When `label` is set (multi-function mode), every line is
 * prefixed with `[slug]` so concurrent servers' output stays readable.
 */
const pipeChildOutput = (child: ChildProcess, label: string | null): void => {
	const prefix = label ? chalk.dim(`[${label}] `) : "";
	const forward = (stream: "stdout" | "stderr"): void => {
		let buffer = "";
		child[stream]?.on("data", (chunk: Buffer) => {
			buffer += chunk.toString();
			const lines = buffer.split("\n");
			buffer = lines.pop() ?? "";
			for (const line of lines) {
				if (READY_PATTERN.test(line)) continue;
				process[stream].write(`${prefix}${line}\n`);
			}
		});
	};
	forward("stdout");
	forward("stderr");
};

const printBanner = (
	running: RunningUnit[],
	envNote?: string,
	envFiles?: string,
): void => {
	log.info("");
	log.info(chalk.green.bold("  Neon Functions dev server"));
	log.info("");
	if (envFiles) {
		log.info(
			`  ${chalk.dim("env files".padEnd(20))} ${chalk.dim(envFiles)}`,
		);
		log.info("");
	}
	for (const r of running) {
		const name = r.unit.label ?? "function";
		const url = urlFor(r.status === "ready" ? r.boundPort : null);
		log.info(`  ${chalk.dim(name.padEnd(20))} ${url}`);
		const env = formatEnvSummary(r.unit.envSummary);
		if (env) log.info(`  ${" ".repeat(20)} ${chalk.dim(env)}`);
	}
	if (envNote) {
		log.info("");
		log.info(`  ${chalk.yellow("!")} ${chalk.dim(`Neon env: ${envNote}`)}`);
	}
	log.info("");
};

/**
 * Render a unit's injected env into one transparent line for the banner, e.g.
 * `env: DATABASE_URL, DATABASE_URL_UNPOOLED · neon.ts: RESEND_API_KEY`. Var **names** only
 * (never values — they're secrets). Returns `''` when nothing is injected, so the caller can
 * skip the line. Exported for unit testing.
 */
export const formatEnvSummary = (summary: ServedUnit["envSummary"]): string => {
	if (!summary) return "";
	const parts: string[] = [];
	if (summary.neon.length > 0) {
		parts.push(`env: ${[...summary.neon].sort().join(", ")}`);
	}
	if (summary.fn.length > 0) {
		parts.push(`neon.ts: ${[...summary.fn].sort().join(", ")}`);
	}
	return parts.join(" · ");
};

const logUnit = (unit: ServedUnit, message: string): void => {
	const prefix = unit.label ? chalk.dim(`[${unit.label}] `) : "";
	log.info(`${prefix}${message}`);
};

type Watcher = {
	sync: (current: () => boolean) => Promise<void>;
	close: () => Promise<void>;
};

const startWatcher = async (
	unit: Pick<ServedUnit, "source" | "bundler">,
	restart: () => void,
): Promise<Watcher> => {
	const { default: chokidar } = await import("chokidar");
	if (unit.bundler !== undefined && unit.bundler !== "esbuild") {
		const sourceStat = statSync(unit.source, { throwIfNoEntry: false });
		const dir =
			sourceStat?.isDirectory() === true
				? unit.source
				: dirname(unit.source);
		return startDirectoryWatcher(chokidar, dir, restart, {
			ignoreDist: false,
		});
	}
	let entry = unit.source;
	try {
		entry = await resolveEsbuildEntry(unit.source);
	} catch {
		// An invalid source may become valid after the next edit.
	}
	const initialInputs = await resolveWatchInputs(entry);
	if (initialInputs === null) {
		return startDirectoryWatcher(chokidar, entry, restart, {
			ignoreDist: true,
		});
	}
	return startInputWatcher(chokidar, entry, initialInputs, restart);
};

/**
 * Watch the neon.ts file itself for changes, firing `onChange` on every save. Used by the
 * supervisor (config mode only) to hot-add/remove/restart functions when the declared set
 * changes. We watch the single config file rather than its import graph: editing neon.ts to
 * add or remove a function is the case that matters, and a plain file watch is robust where
 * the esbuild-based input resolution (built for function bundles) is not a fit for a
 * jiti-loaded config.
 */
const startConfigWatcher = async (
	configPath: string,
	onChange: () => void,
): Promise<Watcher> => {
	const { default: chokidar } = await import("chokidar");
	const watcher = chokidar.watch(configPath, { ignoreInitial: true });
	await once(watcher, "ready");
	watcher.on("all", () => {
		onChange();
	});
	return { sync: () => Promise.resolve(), close: () => watcher.close() };
};

type Chokidar = typeof import("chokidar").default;

const startInputWatcher = async (
	chokidar: Chokidar,
	source: string,
	initialInputs: string[],
	restart: () => void,
): Promise<Watcher> => {
	const watched = new Set<string>([source, ...initialInputs]);
	const watcher = chokidar.watch([...watched], { ignoreInitial: true });
	await once(watcher, "ready");
	watcher.on("all", () => {
		restart();
	});

	const sync = async (current: () => boolean): Promise<void> => {
		const next = await resolveWatchInputs(source);
		if (next === null || !current()) return;
		const desired = new Set<string>([source, ...next]);
		for (const file of desired) {
			if (!watched.has(file)) {
				watcher.add(file);
				watched.add(file);
			}
		}
		for (const file of watched) {
			if (!desired.has(file)) {
				watcher.unwatch(file);
				watched.delete(file);
			}
		}
	};

	return { sync, close: () => watcher.close() };
};

const startDirectoryWatcher = async (
	chokidar: Chokidar,
	source: string,
	restart: () => void,
	options: { ignoreDist: boolean },
): Promise<Watcher> => {
	const watchedDir = statSync(source, {
		throwIfNoEntry: false,
	})?.isDirectory()
		? source
		: dirname(source);
	const isIgnored = (p: string): boolean => {
		const rel = relative(watchedDir, p);
		if (rel === "" || rel === ".") return false;
		if (rel.startsWith("..")) return false;
		const segments = rel.split(/[/\\]/);
		if (segments.includes("node_modules") || segments.includes(".git")) {
			return true;
		}
		return options.ignoreDist && segments.includes("dist");
	};
	const watcher = chokidar.watch(watchedDir, {
		ignoreInitial: true,
		ignored: (path: string) => isIgnored(path),
	});
	await once(watcher, "ready");
	watcher.on("all", () => {
		restart();
	});
	return { sync: () => Promise.resolve(), close: () => watcher.close() };
};

const taskkillArgs = (pid: number) => ["/pid", String(pid), "/T", "/F"];

/** Detached children lead a POSIX process group. Windows needs taskkill /T instead. */
const killTree = async (child: ChildProcess): Promise<void> => {
	const pid = child.pid;
	if (
		pid === undefined ||
		child.exitCode !== null ||
		child.signalCode !== null
	)
		return;
	if (process.platform === "win32") {
		const exited = once(child, "exit");
		try {
			await promisify(execFile)("taskkill", taskkillArgs(pid), {
				timeout: 2000,
			});
		} catch {
			if (child.exitCode === null && child.signalCode === null)
				child.kill("SIGKILL");
		}
		await exited;
		return;
	}
	return new Promise<void>((resolveKill) => {
		let escalated = false;
		let check: NodeJS.Timeout | undefined;
		const finish = () => {
			clearTimeout(check);
			clearTimeout(timeout);
			resolveKill();
		};
		const timeout = setTimeout(() => {
			escalated = true;
			forceKill(child);
			if (child.exitCode !== null || child.signalCode !== null) finish();
		}, 2000);
		const checkGroup = () => {
			// A descendant may still hold the port after its group leader exits.
			if (escalated) return finish();
			try {
				process.kill(-pid, 0);
			} catch (error) {
				if (
					error instanceof Error &&
					"code" in error &&
					error.code === "ESRCH"
				)
					return finish();
			}
			check = setTimeout(checkGroup, 25);
		};
		child.once("exit", checkGroup);
		try {
			process.kill(-pid, "SIGTERM");
		} catch {
			child.kill("SIGTERM");
		}
	});
};

const forceKill = (child: ChildProcess): void => {
	const pid = child.pid;
	if (pid === undefined) {
		child.kill("SIGKILL");
		return;
	}
	if (process.platform === "win32") {
		// Only the process exit hook needs synchronous cleanup.
		const result = spawnSync("taskkill", taskkillArgs(pid), {
			timeout: 2000,
		});
		if (result.status !== 0) child.kill("SIGKILL");
		return;
	}
	try {
		process.kill(-pid, "SIGKILL");
	} catch {
		child.kill("SIGKILL");
	}
};

const resolveRuntimePath = (): string => {
	const here = dirname(fileURLToPath(import.meta.url));
	const candidate = join(here, "..", "dev", "runtime.js");
	if (!existsSync(candidate)) {
		throw new Error(`Could not locate the dev runtime at ${candidate}`);
	}
	return candidate;
};
