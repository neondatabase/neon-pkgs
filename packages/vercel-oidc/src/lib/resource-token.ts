import { acquireToken } from "./token-callback.js";

export interface VercelResourceTokenOptions {
	/** Vercel Marketplace store ID (store_...). Defaults to NEON_VERCEL_RESOURCE_ID. */
	resourceId?: string;
	/** Use Vercel's getVercelOidcToken so deployment identity can refresh too. */
	getDeploymentToken: () => string | Promise<string>;
	fetch?: typeof globalThis.fetch;
}

/** Returns a callback suitable for the AI Gateway provider's getToken option. */
export function createVercelResourceTokenProvider(
	options: VercelResourceTokenOptions,
): () => Promise<string> {
	const resourceId =
		options.resourceId ?? process.env.NEON_VERCEL_RESOURCE_ID;
	if (!resourceId?.trim()) {
		throw new Error(
			"resourceId is required: pass it explicitly or set NEON_VERCEL_RESOURCE_ID",
		);
	}
	let cached: { token: string; refreshAt: number } | undefined;
	let pending: Promise<string> | undefined;

	const acquire = async (): Promise<string> => {
		const deploymentToken = await acquireToken(() =>
			options.getDeploymentToken(),
		);
		if (
			!deploymentToken ||
			deploymentToken.trim() !== deploymentToken ||
			/[\r\n]/.test(deploymentToken)
		) {
			throw new Error("getDeploymentToken must return a non-empty token");
		}
		const started = Date.now();
		const response = await (options.fetch ?? globalThis.fetch)(
			`https://api.vercel.com/v1/integrations/marketplace/resources/${encodeURIComponent(resourceId)}/token`,
			{
				method: "POST",
				headers: {
					Authorization: `Bearer ${deploymentToken}`,
					Accept: "application/json",
					"Content-Type": "application/json",
				},
				body: "{}",
				redirect: "error",
				cache: "no-store",
				signal: AbortSignal.timeout(10_000),
			},
		);
		if (!response.ok) {
			await response.body?.cancel().catch(() => undefined);
			throw new Error(
				`Vercel resource token request failed (${response.status})`,
			);
		}
		const data: unknown = await response.json();
		if (
			typeof data !== "object" ||
			data === null ||
			!("token" in data) ||
			typeof data.token !== "string" ||
			!data.token ||
			data.token.trim() !== data.token ||
			/[\r\n]/.test(data.token) ||
			!("expiresIn" in data) ||
			typeof data.expiresIn !== "number" ||
			!Number.isFinite(data.expiresIn) ||
			data.expiresIn <= 0 ||
			!("tokenType" in data) ||
			typeof data.tokenType !== "string" ||
			data.tokenType.toLowerCase() !== "bearer"
		) {
			throw new Error("Invalid Vercel resource token response");
		}
		// Count from request start so network latency never extends the token's life.
		const lifetime = Math.min(data.expiresIn * 1000, 300_000);
		const refreshAt = started + lifetime - Math.min(30_000, lifetime / 10);
		if (refreshAt <= Date.now())
			throw new Error("Vercel returned an expired resource token");
		cached = { token: data.token, refreshAt };
		return data.token;
	};

	return async () => {
		if (cached && Date.now() < cached.refreshAt) return cached.token;
		if (!pending) {
			pending = acquire().finally(() => {
				pending = undefined;
			});
		}
		return pending;
	};
}
