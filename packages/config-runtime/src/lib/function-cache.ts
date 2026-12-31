import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
	NeonFunctionDeploymentSnapshot,
	NeonFunctionSnapshot,
	ResolvedFunctionConfig,
} from "@neon/config";
import { type BundleFile, unixMode } from "./function-zip.js";

export function branchCacheDir(
	root: string,
	host: string | undefined,
	projectId: string,
	branchId: string,
): string {
	const key = createHash("sha256")
		.update(JSON.stringify([host, projectId, branchId]))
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

/** Throws when a record can't be deleted: a stale one could skip an upload that is needed. */
export async function forgetDeployments(dir: string, slugs: string[]) {
	await Promise.all(
		slugs.map((slug) => rm(join(dir, `fn-${slug}`), { force: true })),
	);
}

export async function recordDeployment(
	dir: string,
	slug: string,
	digest: string,
	warnings: string[],
) {
	try {
		await mkdir(dir, { recursive: true, mode: 0o700 });
		await writeFile(join(dir, `fn-${slug}`), digest, { mode: 0o600 });
	} catch (error) {
		warnings.push(
			`Could not cache the deployment of ${slug}. The next deploy may upload it again: ${error}`,
		);
	}
}
