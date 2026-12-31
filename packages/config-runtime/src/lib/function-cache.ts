import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
	NeonFunctionDeploymentSnapshot,
	NeonFunctionSnapshot,
	ResolvedBranchConfig,
	ResolvedFunctionConfig,
} from "@neon/config";
import { type BundleFile, unixMode } from "./function-zip.js";

/** The services whose variables Neon injects into functions once `neon.ts` turns them on. */
export type InjectedServices = Pick<
	ResolvedBranchConfig,
	"authEnabled" | "dataApiPolicy" | "realtimePolicy"
>;

export function branchCacheDir(
	root: string,
	projectId: string,
	branchId: string,
): string {
	const key = createHash("sha256")
		.update(JSON.stringify([projectId, branchId]))
		.digest("hex");
	return join(root, key);
}

export function bundleDigest(
	bundle: Record<string, BundleFile> | Uint8Array,
): string {
	const hash = createHash("sha256");
	if (ArrayBuffer.isView(bundle)) {
		return hash.update("zip:").update(bundle).digest("hex");
	}
	hash.update("files:");
	for (const path of Object.keys(bundle).sort()) {
		const contents = bundle[path];
		hash.update(`${Buffer.byteLength(path)}:`).update(path);
		// The ZIP records the executable bit, so `chmod` alone changes what is deployed.
		hash.update(`${contents[unixMode] ?? ""}:`);
		hash.update(`${contents.byteLength}:`).update(contents);
	}
	return hash.digest("hex");
}

// Neon returns deployment versions, but neither bundle hashes nor secret values.
// A deleted and recreated function has the same ID (its slug) and starts again at version 1,
// so only the creation time tells its deployment apart from the recorded one.
export function deploymentDigest(
	fn: ResolvedFunctionConfig,
	bundleHash: string,
	functionId: string,
	deployment: NeonFunctionDeploymentSnapshot,
	services: InjectedServices,
): string {
	// A type change must reach the API even when the value is unchanged. Neon accepts
	// config to secret and rejects the reverse with secret_reclassified.
	const env = Object.keys(fn.env)
		.sort()
		.map((key) => [
			key,
			fn.env[key],
			fn.envVars?.[key]?.type === "config" ? "config" : "secret",
		]);
	return createHash("sha256")
		.update(
			JSON.stringify([
				functionId,
				deployment.id,
				deployment.createdAt,
				fn.runtime,
				env,
				bundleHash,
				services.authEnabled,
				services.dataApiPolicy,
				services.realtimePolicy,
			]),
		)
		.digest("hex");
}

/** The running deployment, when no newer one is building or failed and it can be identified. */
export function completedDeployment(fn: NeonFunctionSnapshot) {
	const current = fn.currentDeployment;
	return current?.status === "completed" &&
		current.id === fn.activeDeploymentId &&
		current.createdAt !== undefined
		? current
		: undefined;
}

export async function readDeployment(
	dir: string,
	remote: NeonFunctionSnapshot,
	warnings: string[],
) {
	if (completedDeployment(remote) === undefined) return;
	try {
		return await readFile(join(dir, `fn-${remote.slug}`), "utf8");
	} catch (error) {
		if (
			error instanceof Error &&
			"code" in error &&
			error.code === "ENOENT"
		)
			return;
		warnings.push(
			`Could not read the deployment cache for ${remote.slug}: ${error}`,
		);
	}
}

/**
 * Deletes the branch's records but keeps the directory, which marks the branch as deployed to.
 * Throws when it can't: a stale record could skip an upload that is needed.
 */
export async function forgetDeployments(dir: string) {
	if (!existsSync(dir)) return;
	for (const name of await readdir(dir)) await rm(join(dir, name));
}

/** Marks the branch as deployed to, also when the deployment itself can't be recorded. */
export async function markDeployed(dir: string, warnings: string[]) {
	try {
		await mkdir(dir, { recursive: true, mode: 0o700 });
	} catch (error) {
		warnings.push(`Could not create the deployment cache ${dir}: ${error}`);
	}
}

export async function recordDeployment(
	dir: string,
	slug: string,
	digest: string,
	warnings: string[],
) {
	try {
		await writeFile(join(dir, `fn-${slug}`), digest, { mode: 0o600 });
	} catch (error) {
		warnings.push(
			`Could not cache the deployment of ${slug}. The next deploy may upload it again: ${error}`,
		);
	}
}
