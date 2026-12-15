import { homedir } from "node:os";
import { isAbsolute, relative } from "node:path";
import chalk from "chalk";
import {
	BRANCH_ENV_KEYS,
	ENV_PULL_KEYS,
	isLegacyFunctionBaseUrlKey,
	serviceForEnvKey,
} from "../env_services.js";
import {
	NEON_SERVICE_LABELS,
	NEON_SERVICES,
	type NeonService,
} from "../neon_services.js";
import { getCliName } from "../utils/cli_name.js";
import type { ResolvedBranchRef } from "../utils/enrichers.js";
import type { EnvFileWrite, PullOutcome, StaleStorage } from "./env.js";

const shellQuote = (value: string): string =>
	/^[\w@%+=:,./-]+$/.test(value)
		? value
		: `'${value.replace(/'/g, "'\\''")}'`;

export function createStorageKeyCommand(
	props: {
		projectId: string;
		contextFile?: string;
		file?: string;
		config?: string;
		roleName?: string;
	},
	branchId: string,
	usePolicy: boolean,
): string {
	const args = [
		`${getCliName()} env pull --project-id ${shellQuote(props.projectId)} --branch ${shellQuote(branchId)}`,
	];
	if (props.contextFile)
		args.push("--context-file", shellQuote(props.contextFile));
	if (props.file) args.push("--file", shellQuote(props.file));
	// A scoped pull ignores the policy's envFiles.
	if (!usePolicy || props.file) args.push("--service object-storage");
	else {
		if (props.config) args.push("--config", shellQuote(props.config));
		if (props.roleName)
			args.push("--role-name", shellQuote(props.roleName));
	}
	return [...args, "--create-storage-key"].join(" ");
}

/** Wide enough for the longest label ("Object Storage") plus a gutter, so blocks align. */
const LABEL_WIDTH = 16;

export const row = (label: string, value: string): string =>
	`  ${label.padEnd(LABEL_WIDTH)}${value}`;

/** Relative to `cwd` when the file is inside it, else absolute with the home directory as `~`. */
export const displayPath = (file: string, cwd: string): string => {
	const rel = relative(cwd, file);
	if (rel !== "" && !rel.startsWith("..") && !isAbsolute(rel)) return rel;
	const home = homedir();
	return file.startsWith(`${home}/`) ? `~${file.slice(home.length)}` : file;
};

const BRANCH_GROUP = "Branch";
const OTHER_GROUP = "Other";
const GROUP_ORDER = [
	NEON_SERVICE_LABELS.postgres,
	BRANCH_GROUP,
	...NEON_SERVICES.filter((service) => service !== "postgres").map(
		(service) => NEON_SERVICE_LABELS[service],
	),
	OTHER_GROUP,
];

const groupOf = (key: string): string => {
	if (BRANCH_ENV_KEYS.includes(key)) return BRANCH_GROUP;
	if (isLegacyFunctionBaseUrlKey(key)) return NEON_SERVICE_LABELS.functions;
	const pullKey = ENV_PULL_KEYS.find((candidate) => candidate === key);
	const service = pullKey ? serviceForEnvKey(pullKey) : null;
	return service ? NEON_SERVICE_LABELS[service] : OTHER_GROUP;
};

/** Canonical key order, so a row reads the same whether a key was rewritten or reused. */
const keyRank = (key: string): number => {
	const index = ENV_PULL_KEYS.findIndex((candidate) => candidate === key);
	return index === -1 ? ENV_PULL_KEYS.length : index;
};

const byKeyRank = (a: string, b: string): number =>
	keyRank(a) - keyRank(b) || a.localeCompare(b);

const groupKeys = (keys: readonly string[]): Map<string, string[]> => {
	const groups = new Map<string, string[]>();
	for (const key of [...keys].sort(byKeyRank)) {
		const group = groupOf(key);
		groups.set(group, [...(groups.get(group) ?? []), key]);
	}
	return groups;
};

export const pulledBranch = (branch: ResolvedBranchRef): string =>
	`branch ${chalk.cyan.bold(branch.branchName)} ${chalk.dim(
		`(${branch.branchId}${branch.usedDefault ? ", project default" : ""})`,
	)}`;

const PLAN_SERVICES: Readonly<Record<string, NeonService>> = {
	auth: "auth",
	dataApi: "data-api",
	realtime: "realtime",
};

/** `bucket:uploads` reads as "bucket uploads"; a service identifier as its label. */
const undeployedLabel = (identifier: string): string => {
	const service = PLAN_SERVICES[identifier];
	if (service) return NEON_SERVICE_LABELS[service];
	const separator = identifier.indexOf(":");
	return separator === -1
		? identifier
		: `${identifier.slice(0, separator)} ${identifier.slice(separator + 1)}`;
};

export const formatPulledEnv = (
	outcome: Extract<PullOutcome, { status: "written" }>,
	/** The cwd, or the neon.ts directory when the files come from `envFiles`. */
	relativeTo: string,
	branch?: ResolvedBranchRef,
): string => {
	const credential = outcome.credential;
	const fresh = new Set(
		credential?.fresh.filter(
			(key) => groupOf(key) !== NEON_SERVICE_LABELS["object-storage"],
		),
	);
	const count = outcome.written.length;
	const source = branch ? ` from ${pulledBranch(branch)}` : "";
	const files = outcome.files;
	const several = files.length > 1;
	const pathOf = (write: EnvFileWrite): string =>
		displayPath(write.file, relativeTo);
	const lines = [
		`Pulled ${count} Neon variable${count === 1 ? "" : "s"} into ${several ? `${files.length} files` : files.map(pathOf).join(", ")}${source}`,
	];
	if (several) {
		files.forEach((write, index) => {
			lines.push(row(index === 0 ? "Files" : "", pathOf(write)));
		});
	}
	const groups = groupKeys(outcome.written);
	for (const group of GROUP_ORDER) {
		const keys = groups.get(group);
		if (!keys) continue;
		lines.push(
			row(
				group,
				keys
					.map((key) => (fresh.has(key) ? `${key}*` : key))
					.join(", "),
			),
		);
	}
	for (const write of files) {
		if (write.removed.length === 0) continue;
		lines.push(
			row(
				"Removed",
				`${write.removed.join(", ")}${several ? ` from ${pathOf(write)}` : ""} (not produced by this pull)`,
			),
		);
	}
	if (files.some((write) => write.removed.some(isLegacyFunctionBaseUrlKey))) {
		lines.push(
			row("", 'Use functionBaseUrl("<slug>") from @neon/env instead.'),
		);
	}
	if (outcome.withheld?.includes("object-storage")) {
		lines.push(
			row(
				"Not pulled",
				`Object Storage, to keep the AWS_* keys already in ${files.map(pathOf).join(", ")}. ` +
					`Use \`${getCliName()} env pull -s object-storage\` to replace them.`,
			),
		);
	}
	if (outcome.undeployed) {
		const one = outcome.undeployed.length === 1;
		lines.push(
			row(
				"Not deployed",
				`${outcome.undeployed.map(undeployedLabel).join(", ")}, declared in neon.ts. ` +
					`Run \`${getCliName()} deploy\` to provision ${one ? "it" : "them"} and pull ${one ? "its" : "their"} variables.`,
			),
		);
	}
	if (fresh.size > 0) {
		lines.push("  * AI Gateway credential fetched");
	}
	switch (credential?.storageKey) {
		case "kept":
			lines.push(
				"Kept the local Object Storage key. No storage keys were rotated or revoked.",
			);
			break;
		case "revealed":
			lines.push(
				"Reused an existing Object Storage key. No storage keys were rotated or revoked.",
			);
			break;
	}
	if (credential?.issued && credential.revoked.length > 0) {
		lines.push(
			`Revoked the credential it replaced (${credential.revoked.join(", ")}).`,
		);
	} else if (credential?.issued && credential.superseded.length > 0) {
		lines.push(
			`Left the credential it replaced live (${credential.superseded.join(", ")}): this pull can't tell which other variables still use it. Revoke it in the Neon Console if nothing does.`,
		);
	}
	return `${lines.join("\n")}\n`;
};

/** Names the bucket read behind the removal, so a report carries the response that caused it. */
export const staleStorageWarning = (
	stale: StaleStorage,
	pulled: {
		branchId: string;
		file: string;
		/** The command that pulls this branch into this file again. */
		retry: string;
	},
): string => {
	const { branchId } = pulled;
	const removed =
		`Removed ${stale.removed.join(", ")} from ${pulled.file}: they are Object Storage ` +
		`credentials for branch ${stale.branchId}`;
	if (stale.noBuckets === undefined) {
		return `${removed}, and this pull wrote none for ${branchId}.`;
	}
	const { failed } = stale.noBuckets;
	if (failed === undefined) {
		return (
			`${removed}, and the bucket list for ${branchId} came back empty. ` +
			`Run \`${pulled.retry}\` if ${branchId} should have buckets.`
		);
	}
	const response = [
		failed.status !== undefined ? ` with HTTP ${failed.status}` : "",
		failed.requestId ? ` (request id ${failed.requestId})` : "",
		failed.neonMessage ? `: "${failed.neonMessage}"` : "",
	].join("");
	return `${removed}, and the bucket list for ${branchId} failed${response}.`;
};
