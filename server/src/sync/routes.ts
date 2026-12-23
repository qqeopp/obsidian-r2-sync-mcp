import { Hono } from "hono";
import {
	extractBearerToken,
	getClientIp,
	isConfiguredSecretValid,
	normalizeSecret,
	timingSafeEqualStrings,
} from "../auth/crypto.ts";
import { checkRateLimit, recordAuthFailure } from "../auth/rate-limit.ts";
import { resolveR2QuotaBytes, VaultService } from "../vault/service.ts";
import {
	ConflictError,
	type FileRecord,
	guessContentType,
	MAX_MULTIPART_FILE_BYTES,
	MAX_MULTIPART_PART_BYTES,
	normalizeVaultPath,
	NotFoundError,
	QuotaExceededError,
	sanitizeContentType,
	sanitizeDeviceId,
	VaultPathError,
} from "../vault/types.ts";
import { SYNC_HUB_NAME, type SyncHub } from "./hub.ts";

function getSyncHub(env: Env): DurableObjectNamespace<SyncHub> | null {
	return "SYNC_HUB" in env && env.SYNC_HUB
		? (env.SYNC_HUB as unknown as DurableObjectNamespace<SyncHub>)
		: null;
}

const MAX_SYNC_FILE_BYTES = 30 * 1024 * 1024;
const WS_TICKET_HEX_REGEX = /^[0-9a-f]{48}$/i;
const SYNC_AUTH_MAX_FAILURES = 20;
const SYNC_AUTH_WINDOW_SECONDS = 60;
const SYNC_CLEAN_IP_CACHE_MS = 10_000;
const BYTES_PER_GB = 1000 * 1000 * 1000;

class PayloadTooLargeError extends Error {
	readonly status = 413;
	constructor(message: string) {
		super(message);
		this.name = "PayloadTooLargeError";
	}
}

type PublicFileRecord = Omit<FileRecord, "r2_key">;

function toPublicFileRecord(meta: FileRecord | null): PublicFileRecord | null {
	if (!meta) return null;
	const { r2_key: _internalKey, ...publicRecord } = meta;
	return publicRecord;
}

async function readBodyWithLimit(
	body: ReadableStream<Uint8Array> | null,
	maxBytes: number,
	errorLabel: string,
): Promise<Uint8Array> {
	if (!body) return new Uint8Array(0);
	const reader = body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value || value.byteLength === 0) continue;
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel().catch(() => {});
				throw new PayloadTooLargeError(`${errorLabel} (${maxBytes} bytes)`);
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	if (chunks.length === 0) return new Uint8Array(0);
	if (chunks.length === 1) return chunks[0];
	const merged = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		merged.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return merged;
}

function validateDeclaredContentLength(
	rawHeader: string | undefined,
	maxBytes: number,
	errorLabel: string,
): void {
	if (!rawHeader) return;
	const parsed = Number(rawHeader);
	if (!Number.isFinite(parsed) || parsed < 0) {
		throw new VaultPathError("Invalid 'Content-Length' header");
	}
	if (parsed > maxBytes) {
		throw new PayloadTooLargeError(`${errorLabel} (${maxBytes} bytes)`);
	}
}

function buildAttachmentDisposition(vaultPath: string): string {
	const rawName = vaultPath.slice(vaultPath.lastIndexOf("/") + 1) || "file";
	const asciiName = rawName.replace(/[^A-Za-z0-9._-]/g, "_") || "file";
	const encodedName = encodeURIComponent(rawName).replace(
		/['()*]/g,
		(c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
	);
	return `attachment; filename="${asciiName}"; filename*=UTF-8''${encodedName}`;
}

function buildDownloadSecurityHeaders(
	filePath: string,
	rawContentType?: string,
): Record<string, string> {
	return {
		"Content-Type": sanitizeContentType(rawContentType, filePath),
		"Content-Disposition": buildAttachmentDisposition(filePath),
		"Content-Security-Policy": "sandbox",
		"X-Content-Type-Options": "nosniff",
		"X-Frame-Options": "DENY",
		"Referrer-Policy": "no-referrer",
		"Cache-Control": "no-store",
	};
}

function buildFileHeaders(meta: FileRecord, contentLength: number): Record<string, string> {
	return {
		...buildDownloadSecurityHeaders(meta.path, meta.content_type || "application/octet-stream"),
		"Content-Length": String(contentLength),
		"Accept-Ranges": "bytes",
		"X-Vault-Path": encodeURIComponent(meta.path),
		"X-Vault-Version": String(meta.version),
		"X-Vault-Seq": String(meta.seq),
		"X-Vault-Sha256": meta.sha256,
		"X-Vault-Size": String(meta.size),
		"X-Vault-Updated-At": String(meta.updated_at),
		"X-Vault-Updated-By": sanitizeDeviceId(meta.updated_by),
	};
}

function getQuotaEnv(env: Env): { accountId?: string; apiToken?: string; quotaGb?: string } {
	const envRecord = env as unknown as Record<string, string | undefined>;
	return {
		accountId: envRecord.CF_ACCOUNT_ID,
		apiToken: envRecord.CF_API_TOKEN,
		quotaGb: envRecord.R2_QUOTA_GB,
	};
}

function parseOptionalBaseVersion(raw: unknown): number | undefined {
	if (raw === undefined || raw === null || raw === "") return undefined;
	const parsed = typeof raw === "number" ? raw : Number(raw);
	if (!Number.isInteger(parsed) || parsed < 0) {
		throw new VaultPathError("Invalid 'baseVersion' parameter");
	}
	return parsed;
}

export function createSyncRouter(): Hono<{ Bindings: Env; Variables: { wsDeviceId?: string } }> {
	const app = new Hono<{ Bindings: Env; Variables: { wsDeviceId?: string } }>();

	// Defensive headers on HTTP responses (kept here too so standalone createSyncRouter() callers stay hardened).
	app.use("*", async (c, next) => {
		await next();
		const res = c.res as Response & { webSocket?: WebSocket };
		if (!res || res.status === 101 || res.webSocket) return;
		if (!res.headers.has("X-Content-Type-Options")) {
			res.headers.set("X-Content-Type-Options", "nosniff");
		}
		if (!res.headers.has("Referrer-Policy")) {
			res.headers.set("Referrer-Policy", "no-referrer");
		}
		if (!res.headers.has("X-Frame-Options")) {
			res.headers.set("X-Frame-Options", "DENY");
		}
		if (!res.headers.has("Cache-Control")) {
			res.headers.set("Cache-Control", "no-store");
		}
	});

	// Authenticate every /sync/* request with SYNC_TOKEN.
	// WebSocket handshakes cannot send custom Authorization headers in browsers/Obsidian,
	// so /sync/ws accepts a 30s single-use ticket issued by POST /sync/ws-ticket instead of putting SYNC_TOKEN in URLs.
	app.use("*", async (c, next) => {
		if (!isConfiguredSecretValid(c.env.SYNC_TOKEN)) {
			return c.json(
				{
					error:
						"Server misconfigured: SYNC_TOKEN is missing, placeholder, or shorter than 16 characters",
				},
				503,
			);
		}

		const clientIp = getClientIp(c.req.raw);
		const preLimit = await checkRateLimit(
			c.env.OAUTH_KV,
			"sync",
			clientIp,
			SYNC_AUTH_MAX_FAILURES,
			{
				cleanCacheTtlMs: SYNC_CLEAN_IP_CACHE_MS,
			},
		);
		if (preLimit.blocked) {
			return c.json({ error: "Too many authentication failures" }, 429, {
				"Retry-After": String(preLimit.retryAfterSeconds),
				"Cache-Control": "no-store",
			});
		}

		const isWsUpgrade =
			(c.req.path === "/sync/ws" || c.req.path === "/ws") &&
			c.req.header("Upgrade")?.toLowerCase() === "websocket";
		const bearer = extractBearerToken(c.req.raw);
		const normalizedSyncToken = normalizeSecret(c.env.SYNC_TOKEN);
		if (bearer && (await timingSafeEqualStrings(bearer, normalizedSyncToken))) {
			await next();
			return;
		}
		if (isWsUpgrade) {
			const ticket = c.req.query("ticket");
			const hub = getSyncHub(c.env);
			if (ticket && WS_TICKET_HEX_REGEX.test(ticket) && hub) {
				const consumed = await hub.getByName(SYNC_HUB_NAME).consumeTicket(ticket);
				if (consumed.valid) {
					if (consumed.deviceId) {
						c.set("wsDeviceId", sanitizeDeviceId(consumed.deviceId));
					}
					await next();
					return;
				}
			}
		}

		const rl = await recordAuthFailure(
			c.env.OAUTH_KV,
			"sync",
			clientIp,
			SYNC_AUTH_MAX_FAILURES,
			SYNC_AUTH_WINDOW_SECONDS,
		);
		if (rl.blocked) {
			return c.json({ error: "Too many authentication failures" }, 429, {
				"Retry-After": String(rl.retryAfterSeconds),
				"Cache-Control": "no-store",
			});
		}
		return c.json({ error: "Unauthorized" }, 401);
	});

	app.onError((err, c) => {
		if (err instanceof VaultPathError) {
			return c.json({ error: err.message }, 400);
		}
		if (err instanceof NotFoundError) {
			return c.json({ error: err.message }, 404);
		}
		if (err instanceof ConflictError) {
			return c.json({ error: err.message, current: toPublicFileRecord(err.current) }, 409);
		}
		if (err instanceof PayloadTooLargeError) {
			return c.json({ error: err.message }, 413);
		}
		if (err instanceof QuotaExceededError) {
			return c.json({ error: err.message }, 507);
		}
		console.error("Sync API error:", err);
		return c.json({ error: "Internal server error" }, 500);
	});

	app.get("/status", async (c) => {
		const vault = new VaultService(c.env);
		const latestSeq = await vault.getLatestSeq();
		return c.json({ ok: true, latestSeq });
	});

	app.get("/r2-usage", async (c) => {
		const forceRefresh = c.req.query("refresh") === "1";
		const vault = new VaultService(c.env);
		const [report, quotaStopPercent] = await Promise.all([
			vault.getR2Usage({ ...getQuotaEnv(c.env), forceRefresh }),
			vault.getQuotaStopPercent(),
		]);
		return c.json({ ...report, quotaStopPercent });
	});

	app.put("/r2-quota-policy", async (c) => {
		const payload = await c.req
			.json<{ quotaStopPercent?: number; quotaGb?: number }>()
			.catch(() => null);
		if (!payload) {
			return c.json({ error: "Invalid JSON payload" }, 400);
		}
		const hasPercent = payload.quotaStopPercent !== undefined;
		const hasQuotaGb = payload.quotaGb !== undefined;
		if (!hasPercent && !hasQuotaGb) {
			return c.json({ error: "Missing 'quotaStopPercent' or 'quotaGb'" }, 400);
		}
		if (
			hasPercent &&
			(typeof payload.quotaStopPercent !== "number" ||
				!Number.isFinite(payload.quotaStopPercent) ||
				payload.quotaStopPercent < 0 ||
				payload.quotaStopPercent > 100)
		) {
			return c.json({ error: "Invalid 'quotaStopPercent' (expected 0..100)" }, 400);
		}
		if (
			hasQuotaGb &&
			(typeof payload.quotaGb !== "number" ||
				!Number.isFinite(payload.quotaGb) ||
				(payload.quotaGb !== 0 && (payload.quotaGb < 0.1 || payload.quotaGb > 10000)))
		) {
			return c.json(
				{ error: "Invalid 'quotaGb' (expected 0 for server default, or 0.1..10000)" },
				400,
			);
		}

		const vault = new VaultService(c.env);
		const quotaEnv = getQuotaEnv(c.env);
		const quotaStopPercent = hasPercent
			? await vault.setQuotaStopPercent(payload.quotaStopPercent!)
			: await vault.getQuotaStopPercent();
		let savedQuotaGb: number | null;
		if (hasQuotaGb) {
			savedQuotaGb = await vault.setStoredQuotaGb(payload.quotaGb === 0 ? null : payload.quotaGb!);
		} else {
			savedQuotaGb = await vault.getStoredQuotaGb();
		}
		const defaultQuotaBytes = resolveR2QuotaBytes(quotaEnv.quotaGb);
		const effectiveQuotaGb =
			savedQuotaGb ?? Math.round((defaultQuotaBytes / BYTES_PER_GB) * 100) / 100;
		return c.json({ ok: true, quotaStopPercent, quotaGb: effectiveQuotaGb });
	});

	app.get("/changes", async (c) => {
		const sinceParam = c.req.query("since") ?? "0";
		const limitParam = c.req.query("limit") ?? "500";
		const since = Number(sinceParam);
		const limit = Number(limitParam);
		if (!Number.isInteger(since) || since < 0) {
			return c.json({ error: "Invalid 'since' cursor" }, 400);
		}
		if (!Number.isInteger(limit) || limit < 1) {
			return c.json({ error: "Invalid 'limit' parameter" }, 400);
		}
		const vault = new VaultService(c.env);
		const result = await vault.listChanges(since, limit);
		return c.json({
			...result,
			changes: result.changes.map((item) => toPublicFileRecord(item)),
		});
	});

	app.get("/files", async (c) => {
		const prefix = c.req.query("prefix");
		const includeDeleted = c.req.query("includeDeleted") === "1";
		const cursor = c.req.query("cursor") || undefined;
		const limitParam = c.req.query("limit");
		let limit = 5000;
		if (limitParam !== undefined && limitParam !== "") {
			limit = Number(limitParam);
			if (!Number.isInteger(limit) || limit < 1) {
				return c.json({ error: "Invalid 'limit' parameter" }, 400);
			}
		}
		const vault = new VaultService(c.env);
		const snapshot = await vault.listFilesSnapshot({
			prefix: prefix || undefined,
			includeDeleted,
			limit,
			cursor,
		});
		return c.json({
			...snapshot,
			files: snapshot.files.map((item) => toPublicFileRecord(item)),
		});
	});

	app.get("/file", async (c) => {
		const path = c.req.query("path");
		if (!path) return c.json({ error: "Missing 'path' query parameter" }, 400);

		const vault = new VaultService(c.env);
		const rangeHeader = c.req.header("Range");
		if (rangeHeader) {
			const match = /^bytes=(\d+)-(\d*)$/i.exec(rangeHeader.trim());
			if (!match) {
				return new Response(null, { status: 416 });
			}
			const meta = await vault.getFileMeta(path);
			if (!meta || meta.deleted === 1) {
				return c.json({ error: `File not found: ${path}` }, 404);
			}
			const start = Number(match[1]);
			const end = match[2] ? Math.min(Number(match[2]), meta.size - 1) : meta.size - 1;
			if (
				meta.size === 0 ||
				!Number.isSafeInteger(start) ||
				!Number.isSafeInteger(end) ||
				start < 0 ||
				start >= meta.size ||
				end < start
			) {
				return new Response(null, {
					status: 416,
					headers: { "Content-Range": `bytes */${meta.size}` },
				});
			}

			const length = end - start + 1;
			const object = await vault.readFileRangeByMeta(meta, {
				offset: start,
				length,
			});
			if (!object) {
				return c.json({ error: `Concurrent modification while reading range for ${path}` }, 409);
			}
			if (object.size !== meta.size || end >= object.size) {
				await object.body?.cancel().catch(() => {});
				return c.json({ error: `Concurrent modification while reading range for ${path}` }, 409);
			}
			return new Response(object.body, {
				status: 206,
				headers: {
					...buildFileHeaders(meta, length),
					"Content-Range": `bytes ${start}-${end}/${meta.size}`,
				},
			});
		}

		const { meta, object } = await vault.readFile(path);
		if (object.size !== meta.size) {
			await object.body?.cancel().catch(() => {});
			return c.json({ error: `Concurrent modification while reading ${path}` }, 409);
		}

		return new Response(object.body, {
			status: 200,
			headers: buildFileHeaders(meta, object.size),
		});
	});

	app.put("/file", async (c) => {
		const path = c.req.query("path");
		if (!path) return c.json({ error: "Missing 'path' query parameter" }, 400);
		normalizeVaultPath(path);

		const baseVersion = parseOptionalBaseVersion(c.req.query("baseVersion"));
		validateDeclaredContentLength(
			c.req.header("Content-Length"),
			MAX_SYNC_FILE_BYTES,
			"File exceeds max upload size",
		);

		const expectedSha256 = c.req.header("X-Content-Sha256")?.trim() || undefined;
		const deviceId = sanitizeDeviceId(c.req.header("X-Device-Id"));
		const contentType = sanitizeContentType(c.req.header("Content-Type") || undefined, path);
		const body = await readBodyWithLimit(
			c.req.raw.body,
			MAX_SYNC_FILE_BYTES,
			"File exceeds max upload size",
		);

		const vault = new VaultService(c.env);
		const result = await vault.putFile({
			path,
			data: body,
			contentType,
			baseVersion,
			expectedSha256,
			updatedBy: deviceId,
			quotaCheck: getQuotaEnv(c.env),
		});

		return c.json({ file: toPublicFileRecord(result.meta), unchanged: result.unchanged });
	});

	app.delete("/file", async (c) => {
		const path = c.req.query("path");
		if (!path) return c.json({ error: "Missing 'path' query parameter" }, 400);

		const baseVersion = parseOptionalBaseVersion(c.req.query("baseVersion"));
		const deviceId = sanitizeDeviceId(c.req.header("X-Device-Id"));
		const vault = new VaultService(c.env);
		const result = await vault.deleteFile({
			path,
			baseVersion,
			updatedBy: deviceId,
		});
		return c.json({ file: toPublicFileRecord(result.meta), alreadyDeleted: result.alreadyDeleted });
	});

	app.post("/multipart/start", async (c) => {
		const payload = await c.req
			.json<{
				path?: unknown;
				contentType?: unknown;
				baseVersion?: unknown;
				sha256?: unknown;
				size?: unknown;
			}>()
			.catch(() => null);
		if (!payload || typeof payload.path !== "string" || !payload.path) {
			return c.json({ error: "Invalid JSON body: expected { path, ... }" }, 400);
		}
		if (payload.contentType !== undefined && typeof payload.contentType !== "string") {
			return c.json({ error: "Invalid 'contentType' field" }, 400);
		}
		if (payload.sha256 !== undefined && typeof payload.sha256 !== "string") {
			return c.json({ error: "Invalid 'sha256' field" }, 400);
		}
		if (
			payload.size !== undefined &&
			(typeof payload.size !== "number" ||
				!Number.isFinite(payload.size) ||
				payload.size < 0 ||
				payload.size > MAX_MULTIPART_FILE_BYTES)
		) {
			return c.json(
				{ error: `Invalid 'size' field (expected 0..${MAX_MULTIPART_FILE_BYTES})` },
				400,
			);
		}

		const baseVersion = parseOptionalBaseVersion(payload.baseVersion);
		const vault = new VaultService(c.env);
		const result = await vault.startMultipartUpload({
			path: payload.path,
			contentType: payload.contentType,
			baseVersion,
			sha256: payload.sha256,
			size: payload.size,
			quotaCheck: getQuotaEnv(c.env),
		});
		if (result.unchanged) {
			return c.json({ unchanged: true, file: toPublicFileRecord(result.meta) });
		}
		return c.json({
			unchanged: false,
			uploadId: result.uploadId,
			partSize: result.partSize,
		});
	});

	app.put("/multipart/part", async (c) => {
		const path = c.req.query("path");
		const uploadId = c.req.query("uploadId");
		const partNumberRaw = c.req.query("partNumber");
		if (!path || !uploadId || !partNumberRaw) {
			return c.json(
				{ error: "Missing required query parameters: path, uploadId, partNumber" },
				400,
			);
		}
		normalizeVaultPath(path);
		const partNumber = Number(partNumberRaw);
		if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10000) {
			return c.json({ error: "Invalid 'partNumber' query parameter" }, 400);
		}

		validateDeclaredContentLength(
			c.req.header("Content-Length"),
			MAX_MULTIPART_PART_BYTES,
			"Part exceeds max upload size",
		);

		const vault = new VaultService(c.env);
		const exists = await vault.hasPendingMultipartUpload(path, uploadId);
		if (!exists) {
			throw new NotFoundError(`Multipart upload not found for ${normalizeVaultPath(path)}`);
		}

		const body = await readBodyWithLimit(
			c.req.raw.body,
			MAX_MULTIPART_PART_BYTES,
			"Part exceeds max upload size",
		);

		await vault.assertWithinR2Quota({ ...getQuotaEnv(c.env), incomingBytes: body.byteLength });
		const part = await vault.uploadMultipartPart({
			path,
			uploadId,
			partNumber,
			data: body,
		});
		return c.json({ partNumber: part.partNumber, etag: part.etag });
	});

	app.post("/multipart/complete", async (c) => {
		const payload = await c.req
			.json<{
				path?: unknown;
				uploadId?: unknown;
				parts?: unknown;
				sha256?: unknown;
				contentType?: unknown;
				baseVersion?: unknown;
			}>()
			.catch(() => null);
		if (
			!payload ||
			typeof payload.path !== "string" ||
			!payload.path ||
			typeof payload.uploadId !== "string" ||
			!payload.uploadId ||
			typeof payload.sha256 !== "string" ||
			!payload.sha256 ||
			!Array.isArray(payload.parts) ||
			payload.parts.length === 0 ||
			payload.parts.length > 10000
		) {
			return c.json(
				{ error: "Invalid JSON body: expected { path, uploadId, parts, sha256 }" },
				400,
			);
		}
		if (payload.contentType !== undefined && typeof payload.contentType !== "string") {
			return c.json({ error: "Invalid 'contentType' field" }, 400);
		}
		const seenParts = new Set<number>();
		const validatedParts: Array<{ partNumber: number; etag: string }> = [];
		for (const rawPart of payload.parts) {
			const p = rawPart as { partNumber?: unknown; etag?: unknown } | null;
			if (
				!p ||
				typeof p.partNumber !== "number" ||
				!Number.isInteger(p.partNumber) ||
				p.partNumber < 1 ||
				p.partNumber > 10000 ||
				typeof p.etag !== "string" ||
				!p.etag ||
				seenParts.has(p.partNumber)
			) {
				return c.json({ error: "Invalid or duplicate part descriptor in 'parts'" }, 400);
			}
			seenParts.add(p.partNumber);
			validatedParts.push({ partNumber: p.partNumber, etag: p.etag });
		}

		const baseVersion = parseOptionalBaseVersion(payload.baseVersion);
		const deviceId = sanitizeDeviceId(c.req.header("X-Device-Id"));
		const vault = new VaultService(c.env);
		await vault.assertWithinR2Quota(getQuotaEnv(c.env));
		const result = await vault.completeMultipartUpload({
			path: payload.path,
			uploadId: payload.uploadId,
			parts: validatedParts,
			sha256: payload.sha256,
			contentType: payload.contentType,
			baseVersion,
			updatedBy: deviceId,
		});
		return c.json({ file: toPublicFileRecord(result.meta), unchanged: result.unchanged });
	});

	app.post("/multipart/abort", async (c) => {
		const payload = await c.req.json<{ path?: unknown; uploadId?: unknown }>().catch(() => null);
		if (
			!payload ||
			typeof payload.path !== "string" ||
			!payload.path ||
			typeof payload.uploadId !== "string" ||
			!payload.uploadId
		) {
			return c.json({ error: "Invalid JSON body: expected { path, uploadId }" }, 400);
		}
		const vault = new VaultService(c.env);
		await vault.abortMultipartUpload({
			path: payload.path,
			uploadId: payload.uploadId,
		});
		return c.json({ aborted: true });
	});

	app.post("/ws-ticket", async (c) => {
		const hub = getSyncHub(c.env);
		if (!hub) {
			return c.json({ error: "Realtime SyncHub binding unavailable" }, 503);
		}
		const deviceId = sanitizeDeviceId(c.req.header("X-Device-Id") || c.req.query("deviceId"));
		const issued = await hub.getByName(SYNC_HUB_NAME).issueTicket(deviceId);
		return c.json(issued);
	});

	app.get("/ws", async (c) => {
		const upgrade = c.req.header("Upgrade");
		if (!upgrade || upgrade.toLowerCase() !== "websocket") {
			return c.json({ error: "Expected Upgrade: websocket" }, 426);
		}
		const hub = getSyncHub(c.env);
		if (!hub) {
			return c.json({ error: "Realtime SyncHub binding unavailable" }, 503);
		}
		const cleanUrl = new URL(c.req.url);
		cleanUrl.searchParams.delete("token");
		cleanUrl.searchParams.delete("ticket");
		const verifiedDevice = c.get("wsDeviceId");
		const sanitizedDevice = sanitizeDeviceId(
			verifiedDevice || cleanUrl.searchParams.get("deviceId"),
		);
		cleanUrl.searchParams.set("deviceId", sanitizedDevice);

		const wsHeaders = new Headers(c.req.raw.headers);
		wsHeaders.delete("Authorization");
		wsHeaders.delete("Cookie");
		return hub.getByName(SYNC_HUB_NAME).fetch(
			new Request(cleanUrl.toString(), {
				method: c.req.method,
				headers: wsHeaders,
			}),
		);
	});

	app.post("/move", async (c) => {
		const payload = await c.req
			.json<{
				fromPath?: unknown;
				toPath?: unknown;
				expectedFromVersion?: unknown;
				overwriteTarget?: unknown;
			}>()
			.catch(() => null);
		if (
			!payload ||
			typeof payload.fromPath !== "string" ||
			!payload.fromPath ||
			typeof payload.toPath !== "string" ||
			!payload.toPath
		) {
			return c.json({ error: "Invalid JSON body: expected { fromPath, toPath }" }, 400);
		}
		const expectedFromVersion = parseOptionalBaseVersion(payload.expectedFromVersion);
		const deviceId = sanitizeDeviceId(c.req.header("X-Device-Id"));
		const vault = new VaultService(c.env);
		const moved = await vault.moveFile({
			fromPath: payload.fromPath,
			toPath: payload.toPath,
			expectedFromVersion,
			overwriteTarget: Boolean(payload.overwriteTarget),
			updatedBy: deviceId,
			quotaCheck: getQuotaEnv(c.env),
		});
		return c.json({ from: toPublicFileRecord(moved.from), to: toPublicFileRecord(moved.to) });
	});

	app.get("/revisions", async (c) => {
		const path = c.req.query("path");
		if (!path) return c.json({ error: "Missing 'path' query parameter" }, 400);
		const vault = new VaultService(c.env);
		const revisions = await vault.listRevisions(path, 50);
		return c.json({ revisions });
	});

	app.get("/revision", async (c) => {
		const path = c.req.query("path");
		const versionRaw = c.req.query("version");
		if (!path) return c.json({ error: "Missing 'path' query parameter" }, 400);
		const version = Number(versionRaw);
		if (!Number.isInteger(version) || version < 1) {
			return c.json({ error: "Invalid 'version' query parameter" }, 400);
		}
		const vault = new VaultService(c.env);
		const { revision, object } = await vault.readRevision(path, version);
		return new Response(object.body, {
			status: 200,
			headers: {
				...buildDownloadSecurityHeaders(revision.path, guessContentType(revision.path)),
				"Content-Length": String(object.size),
				"X-Revision-Version": String(revision.version),
				"X-Revision-Sha256": revision.sha256,
				"X-Revision-Reason": revision.reason,
				"X-Revision-Created-At": String(revision.created_at),
				"X-Revision-Created-By": sanitizeDeviceId(revision.created_by),
			},
		});
	});

	app.post("/restore", async (c) => {
		const payload = await c.req.json<{ path?: unknown; version?: unknown }>().catch(() => null);
		if (
			!payload ||
			typeof payload.path !== "string" ||
			!payload.path ||
			typeof payload.version !== "number" ||
			!Number.isInteger(payload.version) ||
			payload.version < 1
		) {
			return c.json({ error: "Invalid JSON body: expected { path, version }" }, 400);
		}
		const deviceId = sanitizeDeviceId(c.req.header("X-Device-Id"));
		const vault = new VaultService(c.env);
		await vault.assertWithinR2Quota(getQuotaEnv(c.env));
		const file = await vault.restoreRevision({
			path: payload.path,
			version: payload.version,
			updatedBy: deviceId,
		});
		return c.json({ file: toPublicFileRecord(file) });
	});

	return app;
}
