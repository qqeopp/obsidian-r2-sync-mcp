import { sha256Hex } from "./crypto.ts";

export interface RateLimitResult {
	blocked: boolean;
	remaining: number;
	retryAfterSeconds: number;
}

interface RateLimitRecord {
	count: number;
	resetAt: number;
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
		console.warn("Rate limit KV write skipped:", err);
	}
}

export async function checkRateLimit(
	kv: KVNamespace | undefined,
	scope: string,
	clientIp: string,
	maxFailures: number,
): Promise<RateLimitResult> {
	if (!kv) {
		return { blocked: false, remaining: maxFailures, retryAfterSeconds: 0 };
	}
	const key = await buildRateLimitKey(scope, clientIp);
	const raw = await safeKvGet(kv, key);
	const now = Date.now();
	const active = parseActiveRecord(raw, now);
	if (active) {
		if (active.count >= maxFailures) {
			return {
				blocked: true,
				remaining: 0,
				retryAfterSeconds: Math.max(1, Math.ceil((active.resetAt - now) / 1000)),
			};
		}
		return {
			blocked: false,
			remaining: Math.max(0, maxFailures - active.count),
			retryAfterSeconds: 0,
		};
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
	const key = await buildRateLimitKey(scope, clientIp);
	const now = Date.now();
	const safeWindowSeconds = Math.max(60, Math.ceil(windowSeconds));
	const active = parseActiveRecord(await safeKvGet(kv, key), now);
	const count = (active?.count ?? 0) + 1;
	const resetAt = active?.resetAt ?? now + safeWindowSeconds * 1000;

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
 * Avoids redundant double KV reads and skips writes once the caller is already blocked.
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
	const key = await buildRateLimitKey(scope, clientIp);
	const now = Date.now();
	const safeWindowSeconds = Math.max(60, Math.ceil(windowSeconds));
	const active = parseActiveRecord(await safeKvGet(kv, key), now);

	if (active && active.count >= maxRequests) {
		return {
			blocked: true,
			remaining: 0,
			retryAfterSeconds: Math.max(1, Math.ceil((active.resetAt - now) / 1000)),
		};
	}

	const count = (active?.count ?? 0) + 1;
	const resetAt = active?.resetAt ?? now + safeWindowSeconds * 1000;
	const remainingTtlSeconds = Math.max(60, Math.ceil((resetAt - now) / 1000));
	await safeKvPut(kv, key, JSON.stringify({ count, resetAt }), remainingTtlSeconds);

	return {
		blocked: false,
		remaining: Math.max(0, maxRequests - count),
		retryAfterSeconds: 0,
	};
}
