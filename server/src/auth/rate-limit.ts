import { sha256Hex } from "./crypto.ts";

export interface RateLimitResult {
	blocked: boolean;
	remaining: number;
	retryAfterSeconds: number;
}

export interface CheckRateLimitOptions {
	/**
	 * Optional isolate-local TTL (ms) to skip redundant KV reads for IPs recently observed
	 * with zero recorded failures. Evicted immediately on any failure in this isolate.
	 * Only enable on high-entropy token endpoints (e.g. `/sync/*`), never on low-entropy password logins.
	 */
	cleanCacheTtlMs?: number;
}

interface RateLimitRecord {
	count: number;
	resetAt: number;
}

const MAX_MEMORY_ENTRIES = 1024;
const memoryStores = new WeakMap<KVNamespace, Map<string, RateLimitRecord>>();
const cleanIpCaches = new WeakMap<KVNamespace, Map<string, number>>();

function getMemoryStore(kv: KVNamespace): Map<string, RateLimitRecord> {
	let store = memoryStores.get(kv);
	if (!store) {
		store = new Map();
		memoryStores.set(kv, store);
	}
	return store;
}

function getCleanIpCache(kv: KVNamespace): Map<string, number> {
	let cache = cleanIpCaches.get(kv);
	if (!cache) {
		cache = new Map();
		cleanIpCaches.set(kv, cache);
	}
	return cache;
}

function pruneMapIfFull<V>(map: Map<string, V>, isExpired: (value: V) => boolean): void {
	if (map.size < MAX_MEMORY_ENTRIES) return;
	for (const [k, v] of map) {
		if (isExpired(v)) {
			map.delete(k);
		}
	}
	while (map.size >= MAX_MEMORY_ENTRIES) {
		const oldest = map.keys().next().value;
		if (oldest === undefined) break;
		map.delete(oldest);
	}
}

function getActiveMemoryRecord(
	store: Map<string, RateLimitRecord>,
	memKey: string,
	now: number,
): RateLimitRecord | null {
	const rec = store.get(memKey);
	if (!rec) return null;
	if (rec.resetAt <= now) {
		store.delete(memKey);
		return null;
	}
	return rec;
}

function setMemoryRecord(
	store: Map<string, RateLimitRecord>,
	memKey: string,
	record: RateLimitRecord,
	now: number,
): void {
	if (!store.has(memKey)) {
		pruneMapIfFull(store, (v) => v.resetAt <= now);
	}
	store.set(memKey, record);
}

function setCleanIpEntry(
	cache: Map<string, number>,
	memKey: string,
	expiresAt: number,
	now: number,
): void {
	if (!cache.has(memKey)) {
		pruneMapIfFull(cache, (exp) => exp <= now);
	}
	cache.set(memKey, expiresAt);
}

function buildMemoryKey(scope: string, clientIp: string): string {
	return `${scope}:${clientIp}`;
}

async function buildRateLimitKey(scope: string, clientIp: string): Promise<string> {
	const ipHash = await sha256Hex(`rl:${scope}:${clientIp}`);
	return `rl:${scope}:${ipHash}`;
}

function parseActiveRecord(raw: string | null, now: number): RateLimitRecord | null {
	if (!raw) return null;
	try {
		const parsed = JSON.parse(raw) as Partial<RateLimitRecord>;
		if (
			typeof parsed.count === "number" &&
			typeof parsed.resetAt === "number" &&
			parsed.resetAt > now
		) {
			return { count: parsed.count, resetAt: parsed.resetAt };
		}
	} catch {
		// Ignore malformed rate-limit record
	}
	return null;
}

async function safeKvGet(kv: KVNamespace, key: string): Promise<string | null> {
	try {
		return await kv.get(key);
	} catch (err) {
		console.warn("Rate limit KV read skipped:", err);
		return null;
	}
}

async function safeKvPut(
	kv: KVNamespace,
	key: string,
	value: string,
	expirationTtl: number,
): Promise<void> {
	try {
		await kv.put(key, value, { expirationTtl });
	} catch (err) {
		// Cloudflare KV enforces 1 write/sec per key and daily free-tier write caps;
		// degrade gracefully instead of turning auth/registration endpoints into HTTP 500.
		// The synchronous in-memory mirror still enforces the limit within this isolate.
		console.warn("Rate limit KV write skipped:", err);
	}
}

export async function checkRateLimit(
	kv: KVNamespace | undefined,
	scope: string,
	clientIp: string,
	maxFailures: number,
	options?: CheckRateLimitOptions,
): Promise<RateLimitResult> {
	if (!kv) {
		return { blocked: false, remaining: maxFailures, retryAfterSeconds: 0 };
	}

	const now = Date.now();
	const memKey = buildMemoryKey(scope, clientIp);
	const memStore = getMemoryStore(kv);
	const memActive = getActiveMemoryRecord(memStore, memKey, now);

	if (memActive && memActive.count >= maxFailures) {
		return {
			blocked: true,
			remaining: 0,
			retryAfterSeconds: Math.max(1, Math.ceil((memActive.resetAt - now) / 1000)),
		};
	}

	const cleanTtl = options?.cleanCacheTtlMs ?? 0;
	const cleanCache = cleanTtl > 0 ? getCleanIpCache(kv) : null;
	if (cleanCache && !memActive) {
		const cleanUntil = cleanCache.get(memKey);
		if (cleanUntil !== undefined) {
			if (cleanUntil > now) {
				return { blocked: false, remaining: maxFailures, retryAfterSeconds: 0 };
			}
			cleanCache.delete(memKey);
		}
	}

	const key = await buildRateLimitKey(scope, clientIp);
	const raw = await safeKvGet(kv, key);
	const checkNow = Date.now();
	const kvActive = parseActiveRecord(raw, checkNow);
	const latestMem = getActiveMemoryRecord(memStore, memKey, checkNow);

	const effectiveCount = Math.max(kvActive?.count ?? 0, latestMem?.count ?? 0);
	if (effectiveCount > 0) {
		const resetAt =
			kvActive && latestMem
				? Math.max(kvActive.resetAt, latestMem.resetAt)
				: (kvActive?.resetAt ?? latestMem!.resetAt);
		if (!latestMem || effectiveCount > latestMem.count) {
			setMemoryRecord(memStore, memKey, { count: effectiveCount, resetAt }, checkNow);
		}
		cleanCache?.delete(memKey);
		if (effectiveCount >= maxFailures) {
			return {
				blocked: true,
				remaining: 0,
				retryAfterSeconds: Math.max(1, Math.ceil((resetAt - checkNow) / 1000)),
			};
		}
		return {
			blocked: false,
			remaining: Math.max(0, maxFailures - effectiveCount),
			retryAfterSeconds: 0,
		};
	}

	if (cleanCache && cleanTtl > 0) {
		setCleanIpEntry(cleanCache, memKey, checkNow + cleanTtl, checkNow);
	}
	return { blocked: false, remaining: maxFailures, retryAfterSeconds: 0 };
}

export async function recordAuthFailure(
	kv: KVNamespace | undefined,
	scope: string,
	clientIp: string,
	maxFailures: number,
	windowSeconds: number,
): Promise<RateLimitResult> {
	if (!kv) {
		return { blocked: false, remaining: maxFailures, retryAfterSeconds: 0 };
	}

	// Synchronously increment in-memory mirror BEFORE any await so concurrent bursts
	// cannot race KV's eventual consistency or 1-write/sec per-key limit.
	const now = Date.now();
	const safeWindowSeconds = Math.max(60, Math.ceil(windowSeconds));
	const memKey = buildMemoryKey(scope, clientIp);
	const memStore = getMemoryStore(kv);
	getCleanIpCache(kv).delete(memKey);

	const prevMem = getActiveMemoryRecord(memStore, memKey, now);
	const nextMemCount = (prevMem?.count ?? 0) + 1;
	const memResetAt = prevMem?.resetAt ?? now + safeWindowSeconds * 1000;
	setMemoryRecord(memStore, memKey, { count: nextMemCount, resetAt: memResetAt }, now);

	const key = await buildRateLimitKey(scope, clientIp);
	const kvActive = parseActiveRecord(await safeKvGet(kv, key), now);
	const count = Math.max(nextMemCount, (kvActive?.count ?? 0) + 1);
	const resetAt = kvActive?.resetAt ?? memResetAt;

	const currentMem = getActiveMemoryRecord(memStore, memKey, now);
	if (!currentMem || count > currentMem.count) {
		setMemoryRecord(memStore, memKey, { count, resetAt }, now);
	}

	const remainingTtlSeconds = Math.max(60, Math.ceil((resetAt - now) / 1000));
	await safeKvPut(kv, key, JSON.stringify({ count, resetAt }), remainingTtlSeconds);

	const blocked = count >= maxFailures;
	return {
		blocked,
		remaining: Math.max(0, maxFailures - count),
		retryAfterSeconds: blocked ? Math.max(1, Math.ceil((resetAt - now) / 1000)) : 0,
	};
}

/**
 * Single-read rate-limit check-and-increment for request-capped endpoints such as `/oauth/register`.
 * Synchronously mirrors increments in memory to block concurrent bursts even under KV 429 limits,
 * and skips KV writes once the caller is already blocked.
 */
export async function consumeRateLimitSlot(
	kv: KVNamespace | undefined,
	scope: string,
	clientIp: string,
	maxRequests: number,
	windowSeconds: number,
): Promise<RateLimitResult> {
	if (!kv) {
		return { blocked: false, remaining: maxRequests, retryAfterSeconds: 0 };
	}

	const now = Date.now();
	const safeWindowSeconds = Math.max(60, Math.ceil(windowSeconds));
	const memKey = buildMemoryKey(scope, clientIp);
	const memStore = getMemoryStore(kv);

	const prevMem = getActiveMemoryRecord(memStore, memKey, now);
	if (prevMem && prevMem.count >= maxRequests) {
		return {
			blocked: true,
			remaining: 0,
			retryAfterSeconds: Math.max(1, Math.ceil((prevMem.resetAt - now) / 1000)),
		};
	}

	// Reserve slot synchronously before awaiting KV to prevent concurrent burst bypass.
	const nextMemCount = (prevMem?.count ?? 0) + 1;
	const memResetAt = prevMem?.resetAt ?? now + safeWindowSeconds * 1000;
	setMemoryRecord(memStore, memKey, { count: nextMemCount, resetAt: memResetAt }, now);

	const key = await buildRateLimitKey(scope, clientIp);
	const kvActive = parseActiveRecord(await safeKvGet(kv, key), now);

	if (kvActive && kvActive.count >= maxRequests) {
		const currentMem = getActiveMemoryRecord(memStore, memKey, now);
		if (!currentMem || kvActive.count > currentMem.count) {
			setMemoryRecord(memStore, memKey, kvActive, now);
		}
		return {
			blocked: true,
			remaining: 0,
			retryAfterSeconds: Math.max(1, Math.ceil((kvActive.resetAt - now) / 1000)),
		};
	}

	const count = Math.max(nextMemCount, (kvActive?.count ?? 0) + 1);
	const resetAt = kvActive?.resetAt ?? memResetAt;
	const currentMem = getActiveMemoryRecord(memStore, memKey, now);
	if (!currentMem || count > currentMem.count) {
		setMemoryRecord(memStore, memKey, { count, resetAt }, now);
	}

	const remainingTtlSeconds = Math.max(60, Math.ceil((resetAt - now) / 1000));
	await safeKvPut(kv, key, JSON.stringify({ count, resetAt }), remainingTtlSeconds);

	return {
		blocked: false,
		remaining: Math.max(0, maxRequests - count),
		retryAfterSeconds: 0,
	};
}
