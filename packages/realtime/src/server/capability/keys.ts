import { decodeBase64UrlStrict } from "./crypto.js";
import {
	ENVELOPE_ALG,
	type EnvelopeKey,
	isXWingPublicKey,
} from "./envelope.js";

const KEYS_PATH = "/.well-known/neon-realtime-keys";
const MAX_CACHE_SECONDS = 600;
// A branch without a key gets one when Neon provisions it. Check again soon.
const NO_KEY_CACHE_SECONDS = 60;
// The keys endpoint lives on the branch's Realtime VM, and a fetch can start
// one: replica start, slot bootstrap and the proxy take longer than 10 s.
const FETCH_TIMEOUT_MS = 30_000;
// While a VM starts, the router and worker answer 502-504. Retry once.
const RETRY_STATUSES = new Set([502, 503, 504]);
const RETRY_DELAY_MS = 1_000;
const KID_PATTERN = /^[A-Za-z0-9_-]{21}[AQgw]$/;
// Switch to a key up to a minute after its use_since, so a client clock ahead
// of the proxy's never seals to a key the proxy doesn't open yet. The proxy
// keeps the previous key open for at least 15 minutes after the switch.
const SWITCH_LATENESS_MS = 60_000;

/** Fetch implementation used for the keys endpoint. */
export type RealtimeFetch = (
	url: string,
	init: RequestInit,
) => Promise<Response>;

/** Public half of a branch's current Realtime key, as the endpoint lists it. */
export interface RealtimePublicKey {
	/** Key ID, 16 bytes in base64url. */
	readonly kid: string;
	/**
	 * The key's HPKE suite, and so its envelopes' header `alg`. This SDK
	 * supports `"HPKE-XWING-SHA256-A256GCM"`.
	 */
	readonly alg: string;
	/** X-Wing public key, 1216 bytes in base64url. */
	readonly pub: string;
}

interface ResolvedKey extends EnvelopeKey {
	readonly jwk: RealtimePublicKey;
}

/** A listed key and the time, in seconds since the epoch, to seal to it from. */
export interface RealtimeListedKey {
	readonly key: ResolvedKey;
	readonly useSince: number;
}

/**
 * The branch's usable keys, never empty, or `undefined` when the branch
 * definitely publishes none: the endpoint answers 400 (a proxy from before v3)
 * or 404, or lists no keys.
 */
export type RealtimeKeySet = readonly RealtimeListedKey[] | undefined;

/** The key to seal to now, or `undefined` when the branch publishes none. */
export type RealtimeKeyLookup = ResolvedKey | undefined;

interface CacheEntry {
	value?: RealtimeKeySet;
	expiresAt: number;
	pending?: Promise<RealtimeKeySet>;
}

// Shared per fetch function and keys URL, so apps that create the SDK per
// request still fetch the key at most once per cache period, and one fetch
// never gets an answer another one got.
let caches = new WeakMap<RealtimeFetch, Map<string, CacheEntry>>();
// Bounds the branches one fetch keeps key lists for. Forgetting one only
// costs it a fetch.
const MAX_CACHED_KEY_LISTS = 1_000;

/** @internal Tests only. */
export function clearRealtimeKeyCache(): void {
	caches = new WeakMap();
}

/** @internal Tests only. */
export function realtimeKeyCacheSize(fetchImpl?: RealtimeFetch): number {
	return caches.get(fetchImpl ?? globalThis.fetch)?.size ?? 0;
}

/**
 * The keys endpoint on the Realtime host: `wss://` becomes `https://` and
 * `ws://` becomes `http://`, keeping the host and port.
 */
export function realtimeKeysUrl(realtimeUrl: string): string {
	let url: URL;
	try {
		url = new URL(realtimeUrl);
	} catch {
		throw new Error("Invalid Realtime URL");
	}
	if (url.protocol === "wss:") url.protocol = "https:";
	else if (url.protocol === "ws:") url.protocol = "http:";
	else if (url.protocol !== "https:" && url.protocol !== "http:") {
		throw new Error("Invalid Realtime URL");
	}
	url.username = "";
	url.password = "";
	url.pathname = KEYS_PATH;
	url.search = "";
	url.hash = "";
	return url.href;
}

/**
 * Return the key to seal to now, chosen from the key list cached as the
 * endpoint's Cache-Control allows, or `undefined` when the branch publishes no
 * key, cached for 60 s. Throws when the answer can't be trusted either way.
 */
export async function cachedRealtimeKey(
	keysUrl: string,
	fetchImpl?: RealtimeFetch,
	clock: () => number = Date.now,
): Promise<RealtimeKeyLookup> {
	const keys = await cachedRealtimeKeys(keysUrl, fetchImpl, clock);
	return keys && selectRealtimeKey(keys, clock());
}

async function cachedRealtimeKeys(
	keysUrl: string,
	fetchImpl: RealtimeFetch | undefined,
	clock: () => number,
): Promise<RealtimeKeySet> {
	const fetchFunction = resolveFetch(fetchImpl);
	let cache = caches.get(fetchFunction);
	if (!cache) {
		cache = new Map();
		caches.set(fetchFunction, cache);
	}
	const entry = cache.get(keysUrl);
	if (entry?.pending || (entry && clock() < entry.expiresAt)) {
		// Most recently used last.
		cache.delete(keysUrl);
		cache.set(keysUrl, entry);
		return entry.pending ?? entry.value;
	}
	// The answer may be older than the request, never newer, so its cache
	// period counts from when the request started.
	const startedAt = clock();
	const current: CacheEntry = { expiresAt: 0 };
	// Keep only an answer that can be reused.
	const forget = () => {
		if (cache.get(keysUrl) === current) cache.delete(keysUrl);
	};
	const pending = loadRealtimeKeys(keysUrl, fetchFunction).then(
		({ keys, cacheSeconds }) => {
			current.pending = undefined;
			current.value = keys;
			current.expiresAt = startedAt + cacheSeconds * 1_000;
			// A slow answer can expire before it arrives.
			if (current.expiresAt <= clock()) forget();
			trimSettled(cache, clock());
			return keys;
		},
		(error: unknown) => {
			current.pending = undefined;
			forget();
			trimSettled(cache, clock());
			throw error;
		},
	);
	current.pending = pending;
	remember(cache, keysUrl, current, startedAt);
	return pending;
}

/** Add an entry as the most recently used, making room for it first. */
function remember(
	cache: Map<string, CacheEntry>,
	keysUrl: string,
	entry: CacheEntry,
	now: number,
): void {
	cache.delete(keysUrl);
	trim(cache, now, MAX_CACHED_KEY_LISTS - 1);
	cache.set(keysUrl, entry);
}

/** Lookups in flight can outnumber the bound. Trim back once one settles. */
function trimSettled(cache: Map<string, CacheEntry>, now: number): void {
	if (cache.size > MAX_CACHED_KEY_LISTS)
		trim(cache, now, MAX_CACHED_KEY_LISTS);
}

/**
 * Drop expired entries, then the least recently used, down to `limit`. A
 * lookup in flight is never dropped, so its callers keep sharing it.
 */
function trim(
	cache: Map<string, CacheEntry>,
	now: number,
	limit: number,
): void {
	for (const [url, cached] of cache) {
		if (!cached.pending && cached.expiresAt <= now) cache.delete(url);
	}
	for (const [url, cached] of cache) {
		if (cache.size <= limit) break;
		if (!cached.pending) cache.delete(url);
	}
}

/** The error when a branch publishes no key and no secret is configured. */
export function noRealtimeKeyError(keysUrl: string): Error {
	return new Error(
		`This branch has no Realtime key yet: ${keysUrl} publishes none`,
	);
}

/**
 * The key to seal to at `nowMs`: with `t` a minute before `nowMs`, the key
 * with the latest `useSince` at or before `t`, else the one with the earliest
 * `useSince`. On a tie, the one listed first.
 */
export function selectRealtimeKey(
	keys: readonly RealtimeListedKey[],
	nowMs: number,
): ResolvedKey {
	const t = nowMs - SWITCH_LATENESS_MS;
	let current: RealtimeListedKey | undefined;
	let earliest: RealtimeListedKey | undefined;
	for (const listed of keys) {
		if (
			listed.useSince * 1_000 <= t &&
			(!current || listed.useSince > current.useSince)
		) {
			current = listed;
		}
		if (!earliest || listed.useSince < earliest.useSince) earliest = listed;
	}
	const chosen = current ?? earliest;
	if (!chosen) throw new Error("No Realtime key to choose from");
	return chosen.key;
}

/**
 * Fetch the endpoint once, without the cache.
 *
 * - Keys: `keys` lists the usable ones, cached per Cache-Control.
 * - No key (400 or 404, or an empty list): `keys` is undefined, cached for
 *   60 s.
 * - Anything else (network error, timeout, other status, a body that is not
 *   a key list, or entries none of which is usable) throws, so the caller
 *   never takes a broken endpoint for a branch without keys.
 *
 * Each attempt has 30 s. A timeout or a 502, 503 or 504 is retried once,
 * after 1 s, since the request may be starting the branch's VM.
 */
export async function loadRealtimeKeys(
	keysUrl: string,
	fetchImpl: RealtimeFetch | undefined,
): Promise<{
	readonly keys: RealtimeKeySet;
	readonly cacheSeconds: number;
}> {
	const { response, body: text } = await fetchWithRetry(
		keysUrl,
		resolveFetch(fetchImpl),
	);
	// A proxy from before v3 has no keys endpoint. It sends every path to its
	// WebSocket upgrade, which refuses a plain GET with 400. Every v3 proxy
	// answers 200 here, so 400 and 404 both mean the branch has no key.
	if (response.status === 400 || response.status === 404) {
		await discardBody(response);
		return { keys: undefined, cacheSeconds: NO_KEY_CACHE_SECONDS };
	}
	if (response.status !== 200) {
		await discardBody(response);
		throw new Error(
			`Could not fetch the Realtime keys from ${keysUrl}: HTTP ${response.status}`,
		);
	}
	let body: unknown;
	try {
		body = JSON.parse(text ?? "");
	} catch (cause) {
		throw new Error(`The Realtime keys from ${keysUrl} are not JSON`, {
			cause,
		});
	}
	if (!isRecord(body) || !Array.isArray(body.keys)) {
		throw new Error(`The Realtime keys from ${keysUrl} are not a key list`);
	}
	if (body.keys.length === 0) {
		return { keys: undefined, cacheSeconds: NO_KEY_CACHE_SECONDS };
	}
	const keys = await usableKeys(body.keys);
	if (keys.length === 0) {
		throw new Error(
			`The Realtime keys from ${keysUrl} list no key this SDK can use`,
		);
	}
	return { keys, cacheSeconds: cacheSeconds(response.headers) };
}

function resolveFetch(fetchImpl: RealtimeFetch | undefined): RealtimeFetch {
	const fetchFunction = fetchImpl ?? globalThis.fetch;
	if (typeof fetchFunction !== "function") {
		throw new Error(
			"Realtime needs fetch() to get the branch key. Pass the fetch option.",
		);
	}
	return fetchFunction;
}

/** A keys answer, with the body of a 200 already read. */
interface KeysAnswer {
	readonly response: Response;
	readonly body?: string;
}

async function fetchWithRetry(
	keysUrl: string,
	fetchFunction: RealtimeFetch,
): Promise<KeysAnswer> {
	for (let attempt = 1; ; attempt += 1) {
		const signal =
			typeof AbortSignal !== "undefined" &&
			typeof AbortSignal.timeout === "function"
				? AbortSignal.timeout(FETCH_TIMEOUT_MS)
				: undefined;
		const retry = attempt === 1;
		let response: Response;
		let body: string | undefined;
		try {
			response = await fetchFunction(keysUrl, {
				method: "GET",
				headers: { accept: "application/json" },
				// The SDK caches the key itself, by Cache-Control. A framework's
				// fetch cache could otherwise keep a rotated key indefinitely.
				cache: "no-store",
				// Only the Realtime host may supply the key the login is sealed
				// to, and a redirect's 404 must not read as "no key".
				redirect: "error",
				...(signal ? { signal } : {}),
			});
			// The body comes after the headers, within the same 30 s, so a VM
			// that stalls mid-answer is retried too.
			if (response.status === 200 && !response.redirected) {
				body = await response.text();
			}
		} catch (cause) {
			if (retry && isTimeout(cause, signal)) {
				await delay(RETRY_DELAY_MS);
				continue;
			}
			throw new Error(
				`Could not fetch the Realtime keys from ${keysUrl}`,
				{
					cause,
				},
			);
		}
		// A custom fetch may follow redirects anyway.
		if (response.redirected) {
			await discardBody(response);
			throw new Error(
				`Could not fetch the Realtime keys from ${keysUrl}: it redirected`,
			);
		}
		if (retry && RETRY_STATUSES.has(response.status)) {
			await discardBody(response);
			await delay(RETRY_DELAY_MS);
			continue;
		}
		return { response, ...(body === undefined ? {} : { body }) };
	}
}

/**
 * Release a body that won't be read, so its connection can be reused. A
 * custom fetch's body may not be a web stream; then there's nothing to do.
 */
async function discardBody(response: Response): Promise<void> {
	try {
		await response.body?.cancel();
	} catch {
		// Already released, or not a web stream.
	}
}

function isTimeout(error: unknown, signal: AbortSignal | undefined): boolean {
	return (
		signal?.aborted === true ||
		(typeof error === "object" &&
			error !== null &&
			(error as { name?: unknown }).name === "TimeoutError")
	);
}

function delay(milliseconds: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function usableKeys(
	entries: readonly unknown[],
): Promise<RealtimeListedKey[]> {
	const keys: RealtimeListedKey[] = [];
	for (const entry of entries) {
		const key = await usableKey(entry);
		if (key) keys.push(key);
	}
	return keys;
}

async function usableKey(
	entry: unknown,
): Promise<RealtimeListedKey | undefined> {
	// Entries of a suite this SDK doesn't know are skipped, so the proxy can
	// list a newer one first.
	if (
		!isRecord(entry) ||
		entry.kty !== "AKP" ||
		entry.alg !== ENVELOPE_ALG ||
		entry.use !== "enc" ||
		typeof entry.kid !== "string" ||
		!KID_PATTERN.test(entry.kid) ||
		typeof entry.pub !== "string"
	)
		return undefined;
	// A proxy from before time windows lists one key without use_since.
	const useSince = "use_since" in entry ? entry.use_since : 0;
	if (!Number.isSafeInteger(useSince) || (useSince as number) < 0) {
		return undefined;
	}
	const jwk = { kid: entry.kid, alg: ENVELOPE_ALG, pub: entry.pub };
	try {
		return {
			key: { ...(await importRealtimePublicKey(jwk)), jwk },
			useSince: useSince as number,
		};
	} catch {
		return undefined;
	}
}

/** Import a public key; rejects one that is not a valid X-Wing key. */
export async function importRealtimePublicKey(
	key: RealtimePublicKey,
): Promise<EnvelopeKey> {
	if (typeof key.kid !== "string" || !KID_PATTERN.test(key.kid)) {
		throw new Error("Invalid Realtime key ID");
	}
	if (key.alg !== ENVELOPE_ALG) {
		throw new Error("Unsupported Realtime key algorithm");
	}
	let publicKey: Uint8Array | undefined;
	try {
		publicKey = decodeBase64UrlStrict(key.pub);
	} catch {
		// Reported below.
	}
	if (!publicKey || !isXWingPublicKey(publicKey)) {
		throw new Error("Invalid Realtime public key");
	}
	return { kid: key.kid, publicKey };
}

/**
 * Honour `max-age` up to 600 s, less the `Age` a shared cache reports, so a
 * key is never kept more than 600 s after the proxy served it. Cache nothing
 * for `no-store` or no header.
 */
function cacheSeconds(headers: Headers): number {
	const directives = (headers.get("cache-control") ?? "")
		.toLowerCase()
		.split(",")
		.map((directive) => directive.trim());
	if (directives.includes("no-store") || directives.includes("no-cache")) {
		return 0;
	}
	for (const directive of directives) {
		const match = /^max-age=(\d+)$/.exec(directive);
		if (match) {
			const maxAge = Math.min(Number(match[1]), MAX_CACHE_SECONDS);
			return Math.max(0, maxAge - ageSeconds(headers));
		}
	}
	return 0;
}

/** The `Age` header, read as RFC 9111 says: its first value, if valid. */
function ageSeconds(headers: Headers): number {
	const age = (headers.get("age") ?? "").split(",")[0]?.trim() ?? "";
	return /^\d+$/.test(age) ? Number(age) : 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
