import { ErrorCode, PlatformError } from "@neon/config";
import { assertZipWithinLimits, enforceLimits } from "./native-packages.js";

/** No size check — the esbuild path without staged native files stayed unlimited. */
export async function zipEntries(
	entries: Record<string, Uint8Array>,
	reproducible = false,
): Promise<Uint8Array> {
	const { zipSync } = await loadFflate();
	if (!reproducible) return zipSync(entries, { level: 6 });
	// ZIP timestamps otherwise make identical deployments hash differently.
	return zipSync(
		Object.fromEntries(
			Object.keys(entries)
				.sort()
				.map((key) => [key, entries[key]]),
		),
		{ level: 6, mtime: new Date(2000, 0, 1) },
	);
}

export async function zipFunctionBundle(
	slug: string,
	entries: Record<string, Uint8Array>,
	reproducible = false,
): Promise<Uint8Array> {
	enforceLimits(slug, entries);
	const zip = await zipEntries(entries, reproducible);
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
