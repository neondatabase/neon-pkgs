import {
	ErrorCode,
	type FunctionBundle,
	PlatformError,
	packagesToStage,
	type ResolvedFunctionConfig,
} from "@neon/config";
import { assertZipWithinLimits, enforceLimits } from "./native-packages.js";

export function zipFunctionFiles(
	fn: ResolvedFunctionConfig,
	entries: FunctionBundle,
): Promise<Uint8Array> {
	// Plain esbuild output has always been exempt from the archive limits.
	if (
		(fn.bundler === "esbuild" || fn.bundler === undefined) &&
		packagesToStage(fn.externalPackages ?? []).length === 0
	)
		return zipEntries(entries);
	return zipFunctionBundle(fn.slug, entries);
}

async function zipEntries(entries: FunctionBundle): Promise<Uint8Array> {
	const { zipSync } = await loadFflate();
	return zipSync(entries, { level: 6 });
}

export async function zipFunctionBundle(
	slug: string,
	entries: FunctionBundle,
): Promise<Uint8Array> {
	enforceLimits(slug, entries);
	const zip = await zipEntries(entries);
	assertZipWithinLimits(slug, zip, entries);
	return zip;
}

async function loadFflate(): Promise<typeof import("fflate")> {
	try {
		return await import("fflate");
	} catch (cause) {
		throw new PlatformError(
			ErrorCode.InvalidConfig,
			[
				"Deploying Neon Functions requires `fflate`, which could not be loaded.",
				"It is a dependency of @neon/config-runtime — reinstall your dependencies (`pnpm install` / `npm install`).",
			].join(" "),
			{ cause },
		);
	}
}
