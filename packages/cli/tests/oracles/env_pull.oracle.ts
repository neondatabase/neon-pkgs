/*
This oracle owns which files `neon env pull` selects before resolving variables
and how the summary names them. It checks `src/env_file.ts#resolveEnvFileTargets`
at return or refusal and `src/commands/env_output.ts#displayPath` at return.

```sh
neon env pull                   # → both apps' files when neon.ts lists both
neon env pull                   # → .env.local in a new project without Nuxt
neon env pull --file .env.dev   # → only .env.dev in the working directory
neon env pull --file ""         # → error, no implicit target
neon env pull --file ..env      # → the summary says ..env
```

An unset shell variable in `--file "$TARGET"` still supplies an argument.
Treating it as omission can refresh and prune a different app's file. And
`..env` names a file in this directory, while `../env` names one outside.

For every layout, an explicit file selects only its cwd-relative or absolute
target, so an empty argument cannot select a file; otherwise the policy list
wins, then existing .env, existing .env.local, then .env for Nuxt or .env.local
elsewhere (README, "env pull": "--file writes only the file it names").
For every checked policy list with a bad or unwritable entry, the entire
selection fails and names that entry and cause (src/commands/env.test.ts,
"fails on %s before minting a credential or writing any file").
For every target the summary uses a relative path inside its base, and an
absolute path with home abbreviated outside it
(displayPath JSDoc and src/commands/env_output.test.ts).

The layout supplies the three possible bases separately: the project, the
working directory and the policy directory. The model ranks the available
destinations, while the driver creates real files. The summary model knows
where each path started, without interpreting its spelling.

Limits: the policy list has already passed @neon/config validation. The
oracle stops before branch reads, credential issuance and file writes. It
does not decide whether explicit paths require the policy's preflight checks,
or how to handle two names for the same physical file. Permission cases require
a user subject to POSIX write permissions. Paths are on one volume.
*/

import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import { displayPath } from "../../src/commands/env_output.js";
import { resolveEnvFileTargets } from "../../src/env_file.js";

const targets = "pull targets";
const entries = ["api/.env", "web/.env.local"];
const sources = ["empty", "relative", "absolute", "policy", "default"] as const;
const configs = ["", "ts", "mts", "cts", "js", "mjs", "cjs"];
const existing = [[], [".env"], [".env.local"], [".env", ".env.local"]];

// The command omits the list for --file. The resolver also promises that
// --file wins if a caller already has a list.
const layouts = sources.flatMap((source) => {
	const lists =
		source === "policy"
			? [true]
			: source === "default"
				? [false]
				: [false, true];
	return lists.flatMap((listed) =>
		configs.flatMap((nuxt) =>
			existing.map((files) => ({ source, listed, nuxt, files })),
		),
	);
});

// A bare ".env" would resolve under app instead of its linked parent.
const projectPath = (base: string, path: string) =>
	path.startsWith(base + sep)
		? path.slice(base.length + 1)
		: { unexpectedPath: path };

oracleProperty({
	id: "env-pull-targets",
	law: {
		statement:
			"For every layout, --file selects only its named file or fails if empty, else envFiles wins, then an existing .env or .env.local in that order, then .env for Nuxt or .env.local otherwise.",
		authority:
			"README.md, env pull; resolveEnvFilePath and resolveEnvFileTargets JSDoc; src/env_file.test.ts, keeps an absolute --file.",
		limits: "One linked subdirectory, a pre-resolved two-file list and six Nuxt config extensions. No policy evaluation or writes.",
	},
	owns: ["src/env_file.ts#resolveEnvFileTargets"],
	histories: {
		enumerated: layouts,
		states: [
			...sources,
			"explicit without list",
			"explicit with list",
			"both exist",
			"Nuxt default",
			"local default",
		],
	},
	reached: ({ source, listed, nuxt, files }) => [
		source,
		...(source !== "default" && source !== "policy"
			? [listed ? "explicit with list" : "explicit without list"]
			: []),
		...(source === "default" && files.length === 2 ? ["both exist"] : []),
		...(source === "default" && !files.length
			? [nuxt ? "Nuxt default" : "local default"]
			: []),
	],
	model: ({ source, nuxt, files }) => {
		// The documented preference is independent of directory listing order.
		const preferred = [".env", ".env.local"].find((f) => files.includes(f));
		return {
			empty: "refused --file",
			relative: { files: [join("app", ".env.dev")] },
			absolute: { files: [".env.dev"] },
			policy: {
				files: entries.map((f) => join("infra", f)),
				root: "infra",
			},
			default: { files: [preferred ?? (nuxt ? ".env" : ".env.local")] },
		}[source];
	},
	driver: ({ source, listed, nuxt, files }, observe) => {
		const base = mkdtempSync(join(tmpdir(), "pull-"));
		try {
			const cwd = join(base, "app");
			mkdirSync(cwd);
			for (const dir of ["web", "api"]) {
				mkdirSync(join(base, "infra", dir), { recursive: true });
			}
			writeFileSync(join(base, "infra/api/.env"), "");
			for (const file of files) writeFileSync(join(base, file), "");
			if (nuxt) writeFileSync(join(base, `nuxt.config.${nuxt}`), "");
			const file = {
				empty: "",
				relative: ".env.dev",
				absolute: join(base, ".env.dev"),
				policy: undefined,
				default: undefined,
			}[source];
			try {
				const result = resolveEnvFileTargets(
					{ cwd, contextFile: "../.neon" },
					file,
					listed
						? { entries, neonTs: join(base, "infra/neon.ts") }
						: undefined,
				);
				observe("selection", {
					files: result.files.map((path) => projectPath(base, path)),
					...(result.root !== undefined
						? { root: projectPath(base, result.root) }
						: {}),
				});
			} catch (error) {
				observe(
					"selection",
					error instanceof Error && error.message.includes("--file")
						? "refused --file"
						: error,
				);
			}
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	},
	check: (_, trace, expected) =>
		differs("selection", targets, trace[0]?.value, expected) ?? pass,
	calibrations: [
		{
			name: "an empty --file writes the default",
			law: targets,
			history: { enumerated: 0 },
			corrupt: () => [
				{ checkpoint: "selection", value: { files: [".env.local"] } },
			],
		},
		{
			name: "a bare default would write to the caller's directory",
			law: targets,
			history: {
				enumerated: layouts.findIndex(
					({ source }) => source === "default",
				),
			},
			corrupt: () => [
				{
					checkpoint: "selection",
					value: { files: [projectPath(tmpdir(), ".env.local")] },
				},
			],
		},
	],
});

const refusal = "invalid policy entry";
// A valid neighbor makes returning a partial list observable.
const problems = {
	missingParent: ["missing/.env", "missing/.env.local"],
	regularParent: ["file/.env", "file/.env.local"],
	directory: ["app", "app/web"],
	dangling: ["link"],
	unwritable: ["locked/.env", "readonly"],
	external: ["outside/.env", "outside", "sibling/.env", "sibling/existing"],
	metadata: ["neon.ts", "context.json", "app/.neon", "app/.gitignore"],
};
const reasons: Record<string, string> = {
	missingParent: "does not exist",
	regularParent: "is not a directory",
	directory: "is a directory",
	dangling: "is a symlink to a missing file",
	unwritable: "is not writable",
	external: ", outside ",
	metadata: "is not a dotenv file",
};

oracleProperty({
	id: "env-pull-invalid-policy",
	law: {
		statement:
			"For every envFiles list containing a bad directory, dangling link, unwritable or outside target or project metadata file, target selection refuses the list and identifies the entry and reason.",
		authority:
			'README.md, env pull; src/commands/env.test.ts, "fails on %s before minting a credential or writing any file".',
		limits: "One invalid entry at a time after schema validation, on one volume with POSIX write permissions and no concurrent changes.",
	},
	owns: ["src/env_file.ts#resolveEnvFileTargets"],
	histories: {
		enumerated: Object.entries(problems).flatMap(([kind, paths]) =>
			paths.flatMap((entry) =>
				[true, false].map((first) => ({ kind, entry, first })),
			),
		),
		states: Object.keys(problems),
	},
	reached: ({ kind }) => [kind],
	// Only the offending entry and its cause are fixed by the command tests.
	model: ({ entry, kind }) => ({ entry, reason: reasons[kind] }),
	driver: ({ entry, first }, observe) => {
		const base = mkdtempSync(join(tmpdir(), "pull-"));
		try {
			const cwd = join(base, "project");
			mkdirSync(join(cwd, "app/web"), { recursive: true });
			writeFileSync(join(cwd, "file"), "");
			mkdirSync(join(cwd, "locked"), { mode: 0o555 });
			writeFileSync(join(cwd, "readonly"), "", { mode: 0o444 });
			symlinkSync(base, join(cwd, "outside"), "dir");
			mkdirSync(join(base, "other"));
			writeFileSync(join(base, "other/existing"), "");
			symlinkSync(join(base, "other"), join(cwd, "sibling"), "dir");
			symlinkSync("absent", join(cwd, "link"));
			try {
				const result = resolveEnvFileTargets(
					{ cwd, contextFile: "context.json" },
					undefined,
					{
						entries: first
							? [entry, "app/.env"]
							: ["app/.env", entry],
						neonTs: join(cwd, "neon.ts"),
					},
				);
				observe("refusal", result);
			} catch (error) {
				observe("refusal", String(error).split(base).join("<root>"));
			}
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	},
	check: (_, trace, expected) => {
		const message = trace[0]?.value;
		return typeof message === "string" &&
			message.includes(
				`Cannot write envFiles entry "${expected.entry}"`,
			) &&
			message.includes(expected.reason)
			? pass
			: violation(
					"refusal",
					"Expected the invalid entry and its cause",
					refusal,
					{ actual: message, expected },
				);
	},
	calibrations: [
		{
			name: "returns only the usable file",
			law: refusal,
			history: { enumerated: 0 },
			corrupt: () => [
				{ checkpoint: "refusal", value: { files: ["app/.env"] } },
			],
		},
	],
});

const summary = "summary path";
const home = homedir();
const cwd = join(home, "project");
const places = ["inside", "sibling", "elsewhere"] as const;
const names = ["..env", "a", ".env", "...", "..app/.env", "app/..env"];

oracleProperty({
	id: "env-pull-summary-path",
	law: {
		statement:
			"For every file the summary uses a relative path inside its base, otherwise an absolute path with the home directory abbreviated as ~.",
		authority:
			'displayPath JSDoc in src/commands/env_output.ts and its test "is relative inside cwd and absolute outside it".',
		limits: "Native paths to files, with a non-root home directory. The base directory itself is not a file.",
	},
	owns: ["src/commands/env_output.ts#displayPath"],
	histories: {
		enumerated: places.flatMap((place) =>
			names.map((name) => ({ place, name })),
		),
		states: [...places, "two leading dots"],
	},
	reached: ({ place, name }) => [
		place,
		...(place === "inside" && name.startsWith("..")
			? ["two leading dots"]
			: []),
	],
	// Location is generated before spelling. A sibling can share the base's prefix.
	model: ({ place, name }) =>
		({
			inside: join(name),
			sibling: join("~", "project2", name),
			elsewhere: resolve(home, "..", "other", name),
		})[place],
	driver: ({ place, name }, observe) => {
		const dir = {
			inside: cwd,
			sibling: join(home, "project2"),
			elsewhere: resolve(home, "..", "other"),
		}[place];
		try {
			observe("path", displayPath(join(dir, name), cwd));
		} catch (error) {
			observe("path", error);
		}
	},
	check: (_, trace, expected) =>
		differs("path", summary, trace[0]?.value, expected) ?? pass,
	calibrations: [
		{
			name: "a two-dot filename treated as a parent traversal",
			law: summary,
			history: { enumerated: 0 },
			corrupt: () => [
				{ checkpoint: "path", value: join("~", "project", "..env") },
			],
		},
	],
});
