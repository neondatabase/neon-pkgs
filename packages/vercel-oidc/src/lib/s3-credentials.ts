import { acquireToken } from "./token-callback.js";

export interface NeonS3Credentials {
	accessKeyId: string;
	secretAccessKey: string;
	expiration: Date;
}

export interface NeonS3CredentialOptions {
	/** Trusted Neon Storage origin used by S3Client; receives the resource bearer token. */
	endpoint: string;
	/** A resource token provider, such as createVercelResourceTokenProvider. */
	getToken: () => Promise<string>;
	fetch?: typeof globalThis.fetch;
}

/** A structural AWS SDK credential provider; no AWS SDK dependency is required. */
export function createNeonS3CredentialProvider(
	options: NeonS3CredentialOptions,
): () => Promise<NeonS3Credentials> {
	const endpoint = new URL(options.endpoint);
	if (
		endpoint.protocol !== "https:" ||
		endpoint.username ||
		endpoint.password ||
		endpoint.search ||
		endpoint.hash ||
		(endpoint.pathname !== "/" && endpoint.pathname !== "")
	) {
		throw new Error("endpoint must be an HTTPS Neon Storage origin");
	}
	let cached: NeonS3Credentials | undefined;
	let refreshAt = 0;
	let pending: Promise<NeonS3Credentials> | undefined;
	const acquire = async (): Promise<NeonS3Credentials> => {
		const token = await acquireToken(() => options.getToken());
		if (!token || token.trim() !== token || /[\r\n]/.test(token))
			throw new Error("getToken must return a non-empty resource token");
		const started = Date.now();
		const response = await (options.fetch ?? globalThis.fetch)(
			new URL("/.neon/oidc/credentials", endpoint),
			{
				method: "POST",
				headers: {
					Authorization: `Bearer ${token}`,
					Accept: "application/json",
				},
				redirect: "error",
				cache: "no-store",
				signal: AbortSignal.timeout(10_000),
			},
		);
		if (!response.ok) {
			await response.body?.cancel().catch(() => undefined);
			throw new Error(
				`Neon Storage credential exchange failed (${response.status})`,
			);
		}
		const data: unknown = await response.json();
		if (
			typeof data !== "object" ||
			data === null ||
			!("access_key_id" in data) ||
			typeof data.access_key_id !== "string" ||
			!data.access_key_id ||
			!("secret_access_key" in data) ||
			typeof data.secret_access_key !== "string" ||
			!data.secret_access_key ||
			!("expires_at" in data) ||
			typeof data.expires_at !== "string"
		) {
			throw new Error(
				"Invalid Neon Storage credential exchange response",
			);
		}
		// Anchor the lifetime to the server clock, then give the AWS SDK a local
		// deadline. HTTP Date has second precision, so round conservatively.
		const serverTime = Date.parse(response.headers.get("Date") ?? "");
		const lifetime = Math.min(
			Date.parse(data.expires_at) - serverTime - 1000,
			300_000,
		);
		const expiration = new Date(started + lifetime);
		const remaining = expiration.getTime() - Date.now();
		if (!Number.isFinite(remaining) || remaining <= 0)
			throw new Error("Invalid Neon Storage credential expiration");
		cached = {
			accessKeyId: data.access_key_id,
			secretAccessKey: data.secret_access_key,
			expiration,
		};
		refreshAt = expiration.getTime() - Math.min(30_000, remaining / 10);
		return { ...cached, expiration: new Date(expiration) };
	};
	return async () => {
		if (cached && Date.now() < refreshAt)
			return { ...cached, expiration: new Date(cached.expiration) };
		if (!pending)
			pending = acquire().finally(() => {
				pending = undefined;
			});
		return pending;
	};
}
