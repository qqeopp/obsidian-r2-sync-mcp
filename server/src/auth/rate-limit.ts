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
	const raw = await kv.get(key);
	if (!raw) {
		return { blocked: false, remaining: maxFailures, retryAfterSeconds: 0 };
	}
	try {
		const parsed = JSON.parse(raw) as Partial<RateLimitRecord>;
		const now = Date.now();
		if (
			typeof parsed.count === "number" &&
			typeof parsed.resetAt === "number" &&
			parsed.resetAt > now
		) {
			if (parsed.count >= maxFailures) {
				return {
					blocked: true,
					remaining: 0,
					retryAfterSeconds: Math.max(1, Math.ceil((parsed.resetAt - now) / 1000)),
				};
			}
			return {
				blocked: false,
				remaining: Math.max(0, maxFailures - parsed.count),
				retryAfterSeconds: 0,
			};
		}
	} catch {
		// Ignore malformed rate-limit record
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
	let count = 0;
	let resetAt = now + safeWindowSeconds * 1000;

	const raw = await kv.get(key);
	if (raw) {
		try {
			const parsed = JSON.parse(raw) as Partial<RateLimitRecord>;
			if (
				typeof parsed.count === "number" &&
				typeof parsed.resetAt === "number" &&
				parsed.resetAt > now
			) {
				count = parsed.count;
				resetAt = parsed.resetAt;
			}
		} catch {
			// Reset corrupted counter
		}
	}

	count += 1;
	const remainingTtlSeconds = Math.max(60, Math.ceil((resetAt - now) / 1000));
	await kv.put(key, JSON.stringify({ count, resetAt }), {
		expirationTtl: remainingTtlSeconds,
	});

	const blocked = count >= maxFailures;
	return {
		blocked,
		remaining: Math.max(0, maxFailures - count),
		retryAfterSeconds: blocked ? Math.max(1, Math.ceil((resetAt - now) / 1000)) : 0,
	};
}
