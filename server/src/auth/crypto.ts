const encoder = new TextEncoder();

export const MIN_SECRET_LENGTH = 16;

const PLACEHOLDER_SECRETS = new Set([
	"dev-sync-token-change-me",
	"dev-admin-password-change-me",
	"changeme",
	"change-me",
]);

export function normalizeSecret(secret: string | undefined | null): string {
	return typeof secret === "string" ? secret.trim() : "";
}

export function isConfiguredSecretValid(secret: string | undefined | null): secret is string {
	const trimmed = normalizeSecret(secret);
	if (trimmed.length < MIN_SECRET_LENGTH) return false;
	if (PLACEHOLDER_SECRETS.has(trimmed.toLowerCase())) return false;
	return true;
}

export function getClientIp(request: Request): string {
	const cfIp = request.headers.get("CF-Connecting-IP")?.trim();
	return cfIp || "unknown";
}

export async function sha256Bytes(data: ArrayBuffer | Uint8Array | string): Promise<ArrayBuffer> {
	const bytes =
		typeof data === "string"
			? encoder.encode(data)
			: data instanceof Uint8Array
				? data
				: new Uint8Array(data);
	return crypto.subtle.digest("SHA-256", bytes);
}

export async function sha256Hex(data: ArrayBuffer | Uint8Array | string): Promise<string> {
	const digest = await sha256Bytes(data);
	return Array.from(new Uint8Array(digest))
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
}

/**
 * Constant-time string comparison by hashing both values to fixed-length
 * 32-byte SHA-256 digests before calling `crypto.subtle.timingSafeEqual`.
 */
export async function timingSafeEqualStrings(a: string, b: string): Promise<boolean> {
	if (!a || !b) return false;
	const [digestA, digestB] = await Promise.all([sha256Bytes(a), sha256Bytes(b)]);
	return crypto.subtle.timingSafeEqual(digestA, digestB);
}

export function extractBearerToken(request: Request): string | null {
	const auth = request.headers.get("Authorization");
	if (!auth) return null;
	const match = auth.match(/^Bearer\s+(.+)$/i);
	return match?.[1]?.trim() || null;
}
