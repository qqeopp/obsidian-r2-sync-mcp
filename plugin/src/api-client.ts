import { requestUrl, type RequestUrlParam, type RequestUrlResponse } from "obsidian";
import { sha256Hex } from "./crypto";
import {
	normalizeServerUrl,
	sanitizeDeviceId,
	stripControlCharacters,
	truncateErrorText,
} from "./format";
import type {
	ChunkProgressCallback,
	DeleteFileResult,
	MoveFileResult,
	PutFileResult,
	RemoteFileChange,
	RevisionInfo,
	SyncTransport,
	TransportAbortOptions,
} from "./sync-types";

export interface R2UsageInfo {
	source: "cloudflare-api" | "d1-estimate";
	usedBytes: number;
	freeQuotaBytes: number;
	quotaGb?: number;
	usedPercent: number;
	objectCount: number;
	publishedBytes: number;
	uploadedBytes: number;
	filesBytes: number;
	revisionsBytes: number;
	quotaStopPercent?: number;
	cached: boolean;
	checkedAt: number;
	apiError?: string;
}

export const MULTIPART_THRESHOLD_BYTES = 15 * 1024 * 1024;
export const DEFAULT_CHUNK_BYTES = 10 * 1024 * 1024;
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
export const TRANSFER_REQUEST_TIMEOUT_MS = 90_000;

const MIN_MULTIPART_PART_BYTES = 1 * 1024 * 1024;
const MAX_MULTIPART_PART_BYTES = 100 * 1024 * 1024;
const MAX_MULTIPART_PARTS = 10_000;
const MAX_RETRY_AFTER_MS = 15_000;
const MIN_RETRY_AFTER_MS = 250;

export class ApiHttpError extends Error {
	readonly status: number;

	constructor(status: number, message: string) {
		super(message);
		this.name = "ApiHttpError";
		this.status = status;
	}
}

export class QuotaExceededApiError extends ApiHttpError {
	override readonly status = 507;

	constructor(message: string) {
		super(507, message);
		this.name = "QuotaExceededApiError";
	}
}

export class RequestAbortedError extends Error {
	constructor(message = "Sync request aborted") {
		super(message);
		this.name = "RequestAbortedError";
	}
}

function createApiStatusError(status: number, message: string): Error {
	if (status === 507) {
		return new QuotaExceededApiError(message);
	}
	return new ApiHttpError(status, message);
}

function getHeaderValue(
	headers: Record<string, string> | undefined,
	name: string,
): string | undefined {
	if (!headers) return undefined;
	const target = name.toLowerCase();
	for (const [k, v] of Object.entries(headers)) {
		if (k.toLowerCase() === target) return v;
	}
	return undefined;
}

function parseRetryAfterMs(headers: Record<string, string> | undefined): number | null {
	const raw = getHeaderValue(headers, "retry-after")?.trim();
	if (!raw) return null;
	const seconds = Number(raw);
	if (Number.isFinite(seconds) && seconds >= 0) {
		return Math.max(MIN_RETRY_AFTER_MS, Math.min(MAX_RETRY_AFTER_MS, Math.round(seconds * 1000)));
	}
	const dateMs = Date.parse(raw);
	if (Number.isFinite(dateMs)) {
		const delta = dateMs - Date.now();
		if (delta > 0) {
			return Math.max(MIN_RETRY_AFTER_MS, Math.min(MAX_RETRY_AFTER_MS, Math.round(delta)));
		}
	}
	return null;
}

function jitteredBackoffMs(attempt: number): number {
	const base = Math.min(4000, 500 * Math.pow(2, attempt));
	return Math.max(100, Math.round(base * (0.75 + Math.random() * 0.25)));
}

function sleep(ms: number, isAborted?: () => boolean): Promise<void> {
	if (isAborted?.()) {
		return Promise.reject(new RequestAbortedError());
	}
	return new Promise((resolve, reject) => {
		let abortPoll: number | null = null;
		const cleanup = () => {
			if (abortPoll !== null) {
				window.clearInterval(abortPoll);
				abortPoll = null;
			}
		};
		const timer = window.setTimeout(() => {
			cleanup();
			if (isAborted?.()) {
				reject(new RequestAbortedError());
			} else {
				resolve();
			}
		}, ms);
		if (isAborted && ms > 200) {
			abortPoll = window.setInterval(() => {
				if (isAborted()) {
					window.clearTimeout(timer);
					cleanup();
					reject(new RequestAbortedError());
				}
			}, 200);
		}
	});
}

async function requestOnceWithTimeout(
	params: RequestUrlParam,
	timeoutMs: number,
	isAborted?: () => boolean,
): Promise<RequestUrlResponse> {
	if (isAborted?.()) {
		throw new RequestAbortedError();
	}
	const reqPromise = requestUrl({ ...params, throw: false });
	// Prevent unhandled rejection if timeout/abort wins the race
	reqPromise.catch(() => {});

	let timeoutId: number | null = null;
	let abortPollId: number | null = null;

	const racers: Array<Promise<RequestUrlResponse>> = [reqPromise];
	if (timeoutMs > 0) {
		racers.push(
			new Promise<never>((_, reject) => {
				timeoutId = window.setTimeout(() => {
					reject(new Error(`Request timed out after ${Math.round(timeoutMs / 1000)}s`));
				}, timeoutMs);
			}),
		);
	}
	if (isAborted) {
		racers.push(
			new Promise<never>((_, reject) => {
				abortPollId = window.setInterval(() => {
					if (isAborted()) {
						reject(new RequestAbortedError());
					}
				}, 200);
			}),
		);
	}

	try {
		const res = await Promise.race(racers);
		if (isAborted?.()) {
			throw new RequestAbortedError();
		}
		return res;
	} finally {
		if (timeoutId !== null) {
			window.clearTimeout(timeoutId);
		}
		if (abortPollId !== null) {
			window.clearInterval(abortPollId);
		}
	}
}

interface RetryOptions {
	maxRetries?: number;
	timeoutMs?: number;
	isAborted?: () => boolean;
	retryOnNetworkError?: boolean;
	retryOn5xx?: boolean;
}

async function requestWithRetry(
	params: RequestUrlParam,
	options: RetryOptions = {},
): Promise<RequestUrlResponse> {
	const maxRetries = options.maxRetries ?? 2;
	const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
	const isAborted = options.isAborted;
	const retryOnNetworkError = options.retryOnNetworkError ?? true;
	const retryOn5xx = options.retryOn5xx ?? true;

	let lastError: unknown;
	for (let attempt = 0; attempt <= maxRetries; attempt++) {
		if (isAborted?.()) {
			throw new RequestAbortedError();
		}
		try {
			const res = await requestOnceWithTimeout(params, timeoutMs, isAborted);
			const isRetryableStatus =
				res.status === 429 ||
				(retryOn5xx
					? res.status >= 500 && res.status !== 507
					: res.status === 503);
			if (isRetryableStatus && attempt < maxRetries) {
				const delayMs = parseRetryAfterMs(res.headers) ?? jitteredBackoffMs(attempt);
				await sleep(delayMs, isAborted);
				continue;
			}
			return res;
		} catch (err) {
			if (err instanceof RequestAbortedError) {
				throw err;
			}
			lastError = err;
			if (retryOnNetworkError && attempt < maxRetries) {
				await sleep(jitteredBackoffMs(attempt), isAborted);
				continue;
			}
			break;
		}
	}
	throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

function safeParseJson<T>(res: RequestUrlResponse, context: string): T {
	try {
		const parsed: unknown = res.json;
		if (parsed === null || typeof parsed !== "object") {
			throw new Error("Expected JSON object");
		}
		return parsed as T;
	} catch {
		throw createApiStatusError(
			res.status,
			`Invalid JSON response for ${context} (${res.status}): ${truncateErrorText(res.text)}`,
		);
	}
}

function parseConflictCurrent(res: RequestUrlResponse, context: string): RemoteFileChange | null {
	try {
		const parsed: unknown = res.json;
		if (parsed && typeof parsed === "object" && "current" in parsed) {
			const current = (parsed as { current?: RemoteFileChange | null }).current;
			return current ?? null;
		}
		return null;
	} catch {
		throw createApiStatusError(
			res.status,
			`Conflict response for ${context} was not valid JSON (${res.status}): ${truncateErrorText(res.text)}`,
		);
	}
}

export interface CloudSyncApiClientOptions {
	isAborted?: () => boolean;
	requestTimeoutMs?: number;
	transferTimeoutMs?: number;
}

export class CloudSyncApiClient implements SyncTransport {
	private readonly rawServerUrl: string;
	private readonly sanitizedToken: string;
	private readonly sanitizedDeviceId: string;
	private readonly defaultIsAborted?: () => boolean;
	private readonly requestTimeoutMs: number;
	private readonly transferTimeoutMs: number;

	constructor(
		serverUrl: string,
		syncToken: string,
		deviceId: string,
		options?: CloudSyncApiClientOptions,
	) {
		this.rawServerUrl = serverUrl;
		this.sanitizedToken = stripControlCharacters(syncToken).trim();
		this.sanitizedDeviceId = sanitizeDeviceId(deviceId);
		this.defaultIsAborted = options?.isAborted;
		this.requestTimeoutMs = options?.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
		this.transferTimeoutMs = options?.transferTimeoutMs ?? TRANSFER_REQUEST_TIMEOUT_MS;
	}

	private resolveAbort(override?: () => boolean): (() => boolean) | undefined {
		if (override && this.defaultIsAborted) {
			const base = this.defaultIsAborted;
			return () => override() || base();
		}
		return override ?? this.defaultIsAborted;
	}

	private getBaseUrl(): string {
		return normalizeServerUrl(this.rawServerUrl);
	}

	private authHeaders(extra?: Record<string, string>): Record<string, string> {
		return {
			Authorization: `Bearer ${this.sanitizedToken}`,
			"X-Device-Id": this.sanitizedDeviceId,
			...extra,
		};
	}

	async checkStatus(options?: TransportAbortOptions): Promise<{ ok: boolean; latestSeq: number }> {
		const baseUrl = this.getBaseUrl();
		const res = await requestWithRetry(
			{
				url: `${baseUrl}/sync/status`,
				method: "GET",
				headers: this.authHeaders(),
			},
			{
				timeoutMs: this.requestTimeoutMs,
				isAborted: this.resolveAbort(options?.isAborted),
			},
		);
		if (res.status < 200 || res.status >= 300) {
			throw createApiStatusError(
				res.status,
				`Status check failed (${res.status}): ${truncateErrorText(res.text)}`,
			);
		}
		const body = safeParseJson<{ ok?: unknown; latestSeq?: unknown }>(res, "status check");
		if (typeof body.ok !== "boolean" || typeof body.latestSeq !== "number") {
			throw new Error("Status check response missing expected fields");
		}
		return { ok: body.ok, latestSeq: body.latestSeq };
	}

	async getChanges(
		sinceSeq: number,
		options?: TransportAbortOptions,
	): Promise<{
		latestSeq: number;
		hasMore: boolean;
		changes: RemoteFileChange[];
	}> {
		const baseUrl = this.getBaseUrl();
		const res = await requestWithRetry(
			{
				url: `${baseUrl}/sync/changes?since=${sinceSeq}&limit=500`,
				method: "GET",
				headers: this.authHeaders(),
			},
			{
				timeoutMs: this.requestTimeoutMs,
				isAborted: this.resolveAbort(options?.isAborted),
			},
		);
		if (res.status < 200 || res.status >= 300) {
			throw createApiStatusError(
				res.status,
				`Fetch changes failed (${res.status}): ${truncateErrorText(res.text)}`,
			);
		}
		const body = safeParseJson<{
			latestSeq?: unknown;
			hasMore?: unknown;
			changes?: unknown;
		}>(res, "fetch changes");
		if (
			typeof body.latestSeq !== "number" ||
			typeof body.hasMore !== "boolean" ||
			!Array.isArray(body.changes)
		) {
			throw new Error("Fetch changes response missing expected fields");
		}
		return {
			latestSeq: body.latestSeq,
			hasMore: body.hasMore,
			changes: body.changes as RemoteFileChange[],
		};
	}

	async downloadFile(
		path: string,
		options?: {
			expectedSize?: number;
			expectedSha256?: string;
			onChunkProgress?: ChunkProgressCallback;
			isAborted?: () => boolean;
		},
	): Promise<ArrayBuffer> {
		const baseUrl = this.getBaseUrl();
		const isAborted = this.resolveAbort(options?.isAborted);
		const expectedSize = options?.expectedSize ?? 0;
		const normalizedExpectedSha = options?.expectedSha256?.trim().toLowerCase() || "";
		const verifyIntegrity = async (data: ArrayBuffer, fallbackSha?: string): Promise<ArrayBuffer> => {
			const expectedHash = normalizedExpectedSha || fallbackSha?.trim().toLowerCase() || "";
			if (!expectedHash) return data;
			const actualHash = await sha256Hex(data);
			if (actualHash !== expectedHash) {
				throw new Error(
					`Download integrity mismatch for ${path}: expected ${expectedHash}, got ${actualHash}`,
				);
			}
			return data;
		};

		if (expectedSize > MULTIPART_THRESHOLD_BYTES) {
			const totalChunks = Math.ceil(expectedSize / DEFAULT_CHUNK_BYTES);
			let outBuffer: ArrayBuffer | null = null;
			let out: Uint8Array | null = null;
			let lockedVersion: string | undefined;
			let lockedSha256: string | undefined;

			for (let chunkIdx = 0; chunkIdx < totalChunks; chunkIdx++) {
				if (isAborted?.()) {
					throw new RequestAbortedError();
				}
				const start = chunkIdx * DEFAULT_CHUNK_BYTES;
				const end = Math.min(start + DEFAULT_CHUNK_BYTES - 1, expectedSize - 1);
				const expectedChunkLength = end - start + 1;
				const res = await requestWithRetry(
					{
						url: `${baseUrl}/sync/file?path=${encodeURIComponent(path)}`,
						method: "GET",
						headers: this.authHeaders({ Range: `bytes=${start}-${end}` }),
					},
					{
						maxRetries: 3,
						timeoutMs: this.transferTimeoutMs,
						isAborted,
					},
				);
				if (chunkIdx === 0 && res.status === 200) {
					const headerSha = getHeaderValue(res.headers, "x-vault-sha256");
					return verifyIntegrity(res.arrayBuffer, headerSha);
				}
				if (res.status !== 206) {
					throw createApiStatusError(
						res.status,
						`Chunk download failed (${res.status}) for ${path}: ${truncateErrorText(res.text)}`,
					);
				}
				const chunkVersion = getHeaderValue(res.headers, "x-vault-version");
				const chunkSha = getHeaderValue(res.headers, "x-vault-sha256")?.trim().toLowerCase();
				if (chunkIdx === 0) {
					lockedVersion = chunkVersion;
					lockedSha256 = chunkSha;
					if (normalizedExpectedSha && chunkSha && chunkSha !== normalizedExpectedSha) {
						throw new Error(`Remote file changed before chunk download completed for ${path}`);
					}
				} else {
					if (lockedVersion && chunkVersion && chunkVersion !== lockedVersion) {
						throw new Error(`Concurrent remote version change during chunk download for ${path}`);
					}
					if (lockedSha256 && chunkSha && chunkSha !== lockedSha256) {
						throw new Error(`Concurrent remote digest change during chunk download for ${path}`);
					}
				}

				const chunkBytes = new Uint8Array(res.arrayBuffer);
				if (chunkBytes.byteLength !== expectedChunkLength) {
					throw new Error(
						`Chunk size mismatch for ${path}: expected ${expectedChunkLength}, got ${chunkBytes.byteLength}`,
					);
				}
				if (out === null) {
					outBuffer = new ArrayBuffer(expectedSize);
					out = new Uint8Array(outBuffer);
				}
				if (start + chunkBytes.byteLength > out.byteLength) {
					throw new Error(`Chunk download exceeded expected file size for ${path}`);
				}
				out.set(chunkBytes, start);
				options?.onChunkProgress?.(chunkIdx + 1, totalChunks);
			}
			if (outBuffer === null) {
				return new ArrayBuffer(0);
			}
			return verifyIntegrity(outBuffer, lockedSha256);
		}

		const res = await requestWithRetry(
			{
				url: `${baseUrl}/sync/file?path=${encodeURIComponent(path)}`,
				method: "GET",
				headers: this.authHeaders(),
			},
			{
				timeoutMs: this.transferTimeoutMs,
				isAborted,
			},
		);
		if (res.status < 200 || res.status >= 300) {
			throw createApiStatusError(
				res.status,
				`Download failed (${res.status}) for ${path}: ${truncateErrorText(res.text)}`,
			);
		}
		return verifyIntegrity(res.arrayBuffer, getHeaderValue(res.headers, "x-vault-sha256"));
	}

	async putFile(
		path: string,
		data: ArrayBuffer,
		baseVersion?: number,
		options?: {
			sha256?: string;
			onChunkProgress?: ChunkProgressCallback;
			isAborted?: () => boolean;
		},
	): Promise<PutFileResult> {
		const baseUrl = this.getBaseUrl();
		const isAborted = this.resolveAbort(options?.isAborted);
		if (isAborted?.()) {
			throw new RequestAbortedError();
		}
		if (data.byteLength > MULTIPART_THRESHOLD_BYTES) {
			return this.putMultipartFile(baseUrl, path, data, baseVersion, options, isAborted);
		}
		const expectedSha = options?.sha256?.trim().toLowerCase() || (await sha256Hex(data));
		const query = new URLSearchParams({ path });
		if (baseVersion !== undefined) {
			query.set("baseVersion", String(baseVersion));
		}
		const res = await requestWithRetry(
			{
				url: `${baseUrl}/sync/file?${query.toString()}`,
				method: "PUT",
				headers: this.authHeaders({
					"Content-Type": guessUploadContentType(path),
					"X-Content-Sha256": expectedSha,
				}),
				body: data,
			},
			{
				timeoutMs: this.transferTimeoutMs,
				isAborted,
			},
		);
		if (res.status === 409) {
			return { status: "conflict", current: parseConflictCurrent(res, `upload ${path}`) };
		}
		if (res.status < 200 || res.status >= 300) {
			throw createApiStatusError(
				res.status,
				`Upload failed (${res.status}) for ${path}: ${truncateErrorText(res.text)}`,
			);
		}
		const body = safeParseJson<{ file?: RemoteFileChange; unchanged?: boolean }>(
			res,
			`upload ${path}`,
		);
		if (!body.file || typeof body.file.sha256 !== "string") {
			throw new Error(`Upload response missing file metadata for ${path}`);
		}
		const remoteSha = body.file.sha256.trim().toLowerCase();
		if (remoteSha && remoteSha !== expectedSha) {
			throw new Error(
				`Upload integrity mismatch for ${path}: expected ${expectedSha}, got ${remoteSha}`,
			);
		}
		return { status: "ok", file: body.file, unchanged: Boolean(body.unchanged) };
	}

	private async abortMultipart(baseUrl: string, path: string, uploadId: string): Promise<void> {
		await requestWithRetry(
			{
				url: `${baseUrl}/sync/multipart/abort`,
				method: "POST",
				headers: this.authHeaders({ "Content-Type": "application/json" }),
				body: JSON.stringify({ path, uploadId }),
			},
			{
				maxRetries: 1,
				timeoutMs: this.requestTimeoutMs,
			},
		);
	}

	private async putMultipartFile(
		baseUrl: string,
		path: string,
		data: ArrayBuffer,
		baseVersion?: number,
		options?: {
			sha256?: string;
			onChunkProgress?: ChunkProgressCallback;
			isAborted?: () => boolean;
		},
		isAborted?: () => boolean,
	): Promise<PutFileResult> {
		const sha256 = options?.sha256?.trim().toLowerCase() || (await sha256Hex(data));
		const contentType = guessUploadContentType(path);

		// Non-idempotent start: avoid blind network retries that could leak orphaned R2 uploadIds.
		const startRes = await requestWithRetry(
			{
				url: `${baseUrl}/sync/multipart/start`,
				method: "POST",
				headers: this.authHeaders({ "Content-Type": "application/json" }),
				body: JSON.stringify({
					path,
					contentType,
					...(baseVersion !== undefined ? { baseVersion } : {}),
					sha256,
					size: data.byteLength,
				}),
			},
			{
				maxRetries: 1,
				timeoutMs: this.requestTimeoutMs,
				isAborted,
				retryOnNetworkError: false,
				retryOn5xx: false,
			},
		);
		if (startRes.status === 409) {
			return {
				status: "conflict",
				current: parseConflictCurrent(startRes, `multipart start ${path}`),
			};
		}
		if (startRes.status < 200 || startRes.status >= 300) {
			throw createApiStatusError(
				startRes.status,
				`Multipart start failed (${startRes.status}) for ${path}: ${truncateErrorText(startRes.text)}`,
			);
		}

		const started = safeParseJson<
			| { unchanged: true; file: RemoteFileChange }
			| { unchanged: false; uploadId: string; partSize: number }
		>(startRes, `multipart start ${path}`);
		if (started.unchanged) {
			if (!started.file) {
				throw new Error(`Multipart start unchanged response missing file metadata for ${path}`);
			}
			return { status: "ok", file: started.file, unchanged: true };
		}

		if (!started.uploadId) {
			throw new Error(`Multipart start response missing uploadId for ${path}`);
		}
		const uploadId = started.uploadId;
		const rawPartSize =
			typeof started.partSize === "number" && Number.isFinite(started.partSize) && started.partSize > 0
				? started.partSize
				: DEFAULT_CHUNK_BYTES;
		const partSize = Math.max(
			MIN_MULTIPART_PART_BYTES,
			Math.min(MAX_MULTIPART_PART_BYTES, Math.floor(rawPartSize)),
		);
		const totalParts = Math.ceil(data.byteLength / partSize);
		if (totalParts > MAX_MULTIPART_PARTS) {
			await this.abortMultipart(baseUrl, path, uploadId).catch(() => {});
			throw new Error(
				`Multipart upload for ${path} requires ${totalParts} parts (exceeds limit ${MAX_MULTIPART_PARTS})`,
			);
		}
		const parts: Array<{ partNumber: number; etag: string }> = [];

		try {
			for (let idx = 0; idx < totalParts; idx++) {
				if (isAborted?.()) {
					throw new RequestAbortedError();
				}
				const partNumber = idx + 1;
				const start = idx * partSize;
				const end = Math.min(start + partSize, data.byteLength);
				const chunk = data.slice(start, end);
				const partQuery = new URLSearchParams({
					path,
					uploadId,
					partNumber: String(partNumber),
				});
				const partRes = await requestWithRetry(
					{
						url: `${baseUrl}/sync/multipart/part?${partQuery.toString()}`,
						method: "PUT",
						headers: this.authHeaders({ "Content-Type": "application/octet-stream" }),
						body: chunk,
					},
					{
						maxRetries: 3,
						timeoutMs: this.transferTimeoutMs,
						isAborted,
					},
				);
				if (partRes.status < 200 || partRes.status >= 300) {
					throw createApiStatusError(
						partRes.status,
						`Multipart part ${partNumber}/${totalParts} failed (${partRes.status}) for ${path}: ${truncateErrorText(partRes.text)}`,
					);
				}
				const uploaded = safeParseJson<{ partNumber?: number; etag?: string }>(
					partRes,
					`multipart part ${partNumber} ${path}`,
				);
				if (typeof uploaded.partNumber !== "number" || !uploaded.etag) {
					throw new Error(`Multipart part ${partNumber} response missing etag for ${path}`);
				}
				parts.push({ partNumber: uploaded.partNumber, etag: uploaded.etag });
				options?.onChunkProgress?.(partNumber, totalParts);
			}

			const completeRes = await requestWithRetry(
				{
					url: `${baseUrl}/sync/multipart/complete`,
					method: "POST",
					headers: this.authHeaders({ "Content-Type": "application/json" }),
					body: JSON.stringify({
						path,
						uploadId,
						parts,
						sha256,
						contentType,
						...(baseVersion !== undefined ? { baseVersion } : {}),
					}),
				},
				{
					maxRetries: 1,
					timeoutMs: this.transferTimeoutMs,
					isAborted,
					retryOnNetworkError: false,
					retryOn5xx: false,
				},
			);
			if (completeRes.status === 409) {
				await this.abortMultipart(baseUrl, path, uploadId).catch(() => {});
				return {
					status: "conflict",
					current: parseConflictCurrent(completeRes, `multipart complete ${path}`),
				};
			}
			if (completeRes.status < 200 || completeRes.status >= 300) {
				throw createApiStatusError(
					completeRes.status,
					`Multipart complete failed (${completeRes.status}) for ${path}: ${truncateErrorText(completeRes.text)}`,
				);
			}
			const completed = safeParseJson<{ file?: RemoteFileChange; unchanged?: boolean }>(
				completeRes,
				`multipart complete ${path}`,
			);
			if (!completed.file || typeof completed.file.sha256 !== "string") {
				throw new Error(`Multipart complete response missing file metadata for ${path}`);
			}
			const remoteSha = completed.file.sha256.trim().toLowerCase();
			if (remoteSha && remoteSha !== sha256) {
				throw new Error(
					`Multipart upload integrity mismatch for ${path}: expected ${sha256}, got ${remoteSha}`,
				);
			}
			return { status: "ok", file: completed.file, unchanged: Boolean(completed.unchanged) };
		} catch (err) {
			await this.abortMultipart(baseUrl, path, uploadId).catch(() => {});
			throw err;
		}
	}

	async deleteFile(
		path: string,
		baseVersion?: number,
		options?: TransportAbortOptions,
	): Promise<DeleteFileResult> {
		const baseUrl = this.getBaseUrl();
		const query = new URLSearchParams({ path });
		if (baseVersion !== undefined) {
			query.set("baseVersion", String(baseVersion));
		}
		const res = await requestWithRetry(
			{
				url: `${baseUrl}/sync/file?${query.toString()}`,
				method: "DELETE",
				headers: this.authHeaders(),
			},
			{
				timeoutMs: this.requestTimeoutMs,
				isAborted: this.resolveAbort(options?.isAborted),
			},
		);
		if (res.status === 409) {
			return { status: "conflict", current: parseConflictCurrent(res, `delete ${path}`) };
		}
		if (res.status < 200 || res.status >= 300) {
			throw createApiStatusError(
				res.status,
				`Delete failed (${res.status}) for ${path}: ${truncateErrorText(res.text)}`,
			);
		}
		const body = safeParseJson<{ file?: RemoteFileChange | null; alreadyDeleted?: boolean }>(
			res,
			`delete ${path}`,
		);
		return {
			status: "ok",
			file: body.file ?? null,
			alreadyDeleted: Boolean(body.alreadyDeleted),
		};
	}

	async moveFile(
		fromPath: string,
		toPath: string,
		expectedFromVersion?: number,
		options?: TransportAbortOptions,
	): Promise<MoveFileResult> {
		const baseUrl = this.getBaseUrl();
		const res = await requestWithRetry(
			{
				url: `${baseUrl}/sync/move`,
				method: "POST",
				headers: this.authHeaders({ "Content-Type": "application/json" }),
				body: JSON.stringify({
					fromPath,
					toPath,
					...(expectedFromVersion !== undefined ? { expectedFromVersion } : {}),
				}),
			},
			{
				maxRetries: 1,
				timeoutMs: this.requestTimeoutMs,
				isAborted: this.resolveAbort(options?.isAborted),
				retryOnNetworkError: false,
				retryOn5xx: false,
			},
		);
		if (res.status === 409) {
			return {
				status: "conflict",
				current: parseConflictCurrent(res, `move ${fromPath} -> ${toPath}`),
			};
		}
		if (res.status < 200 || res.status >= 300) {
			throw createApiStatusError(
				res.status,
				`Move failed (${res.status}) for ${fromPath} -> ${toPath}: ${truncateErrorText(res.text)}`,
			);
		}
		const body = safeParseJson<{ from?: RemoteFileChange | null; to?: RemoteFileChange }>(
			res,
			`move ${fromPath} -> ${toPath}`,
		);
		if (!body.to) {
			throw new Error(`Move response missing destination metadata for ${fromPath} -> ${toPath}`);
		}
		return { status: "ok", from: body.from ?? null, to: body.to };
	}

	async listRevisions(path: string, options?: TransportAbortOptions): Promise<RevisionInfo[]> {
		const baseUrl = this.getBaseUrl();
		const res = await requestWithRetry(
			{
				url: `${baseUrl}/sync/revisions?path=${encodeURIComponent(path)}`,
				method: "GET",
				headers: this.authHeaders(),
			},
			{
				timeoutMs: this.requestTimeoutMs,
				isAborted: this.resolveAbort(options?.isAborted),
			},
		);
		if (res.status < 200 || res.status >= 300) {
			throw createApiStatusError(
				res.status,
				`List revisions failed (${res.status}) for ${path}: ${truncateErrorText(res.text)}`,
			);
		}
		const body = safeParseJson<{ revisions?: RevisionInfo[] }>(res, `list revisions ${path}`);
		return Array.isArray(body.revisions) ? body.revisions : [];
	}

	async getRevisionText(
		path: string,
		version: number,
		options?: TransportAbortOptions,
	): Promise<string | null> {
		const baseUrl = this.getBaseUrl();
		const query = new URLSearchParams({ path, version: String(version) });
		const res = await requestWithRetry(
			{
				url: `${baseUrl}/sync/revision?${query.toString()}`,
				method: "GET",
				headers: this.authHeaders(),
			},
			{
				timeoutMs: this.transferTimeoutMs,
				isAborted: this.resolveAbort(options?.isAborted),
			},
		);
		if (res.status === 404) {
			return null;
		}
		if (res.status < 200 || res.status >= 300) {
			throw createApiStatusError(
				res.status,
				`Get revision v${version} failed (${res.status}) for ${path}: ${truncateErrorText(res.text)}`,
			);
		}
		if (res.arrayBuffer && res.arrayBuffer.byteLength > 0) {
			return new TextDecoder("utf-8", { ignoreBOM: true }).decode(new Uint8Array(res.arrayBuffer));
		}
		return res.text;
	}

	async restoreRevision(
		path: string,
		version: number,
		options?: TransportAbortOptions,
	): Promise<RemoteFileChange> {
		const baseUrl = this.getBaseUrl();
		const res = await requestWithRetry(
			{
				url: `${baseUrl}/sync/restore`,
				method: "POST",
				headers: this.authHeaders({ "Content-Type": "application/json" }),
				body: JSON.stringify({ path, version }),
			},
			{
				maxRetries: 0,
				timeoutMs: this.requestTimeoutMs,
				isAborted: this.resolveAbort(options?.isAborted),
				retryOnNetworkError: false,
				retryOn5xx: false,
			},
		);
		if (res.status < 200 || res.status >= 300) {
			throw createApiStatusError(
				res.status,
				`Restore v${version} failed (${res.status}) for ${path}: ${truncateErrorText(res.text)}`,
			);
		}
		const body = safeParseJson<{ file?: RemoteFileChange }>(res, `restore ${path}`);
		if (!body.file) {
			throw new Error(`Restore response missing file metadata for ${path}`);
		}
		return body.file;
	}

	async issueWsTicket(options?: TransportAbortOptions): Promise<string> {
		const baseUrl = this.getBaseUrl();
		const res = await requestWithRetry(
			{
				url: `${baseUrl}/sync/ws-ticket`,
				method: "POST",
				headers: this.authHeaders(),
			},
			{
				maxRetries: 0,
				timeoutMs: this.requestTimeoutMs,
				isAborted: this.resolveAbort(options?.isAborted),
				retryOnNetworkError: false,
				retryOn5xx: false,
			},
		);
		if (res.status < 200 || res.status >= 300) {
			throw createApiStatusError(
				res.status,
				`Issue WS ticket failed (${res.status}): ${truncateErrorText(res.text)}`,
			);
		}
		const body = safeParseJson<{ ticket?: string }>(res, "WS ticket");
		if (!body.ticket) {
			throw new Error("Server returned empty WebSocket ticket");
		}
		return body.ticket;
	}

	async getR2Usage(forceRefresh = false, options?: TransportAbortOptions): Promise<R2UsageInfo> {
		const baseUrl = this.getBaseUrl();
		const suffix = forceRefresh ? "?refresh=1" : "";
		const res = await requestWithRetry(
			{
				url: `${baseUrl}/sync/r2-usage${suffix}`,
				method: "GET",
				headers: this.authHeaders(),
			},
			{
				timeoutMs: this.requestTimeoutMs,
				isAborted: this.resolveAbort(options?.isAborted),
			},
		);
		if (res.status < 200 || res.status >= 300) {
			throw createApiStatusError(
				res.status,
				`Fetch R2 usage failed (${res.status}): ${truncateErrorText(res.text)}`,
			);
		}
		return safeParseJson<R2UsageInfo>(res, "R2 usage");
	}

	async setR2QuotaPolicy(
		policy: { quotaStopPercent?: number; quotaGb?: number },
		options?: TransportAbortOptions,
	): Promise<void> {
		const baseUrl = this.getBaseUrl();
		const res = await requestWithRetry(
			{
				url: `${baseUrl}/sync/r2-quota-policy`,
				method: "PUT",
				headers: this.authHeaders({ "Content-Type": "application/json" }),
				body: JSON.stringify(policy),
			},
			{
				timeoutMs: this.requestTimeoutMs,
				isAborted: this.resolveAbort(options?.isAborted),
			},
		);
		if (res.status < 200 || res.status >= 300) {
			throw createApiStatusError(
				res.status,
				`Update R2 quota policy failed (${res.status}): ${truncateErrorText(res.text)}`,
			);
		}
	}
}

function guessUploadContentType(path: string): string {
	const lower = path.toLowerCase();
	if (lower.endsWith(".md")) return "text/markdown; charset=utf-8";
	if (lower.endsWith(".txt")) return "text/plain; charset=utf-8";
	if (lower.endsWith(".css")) return "text/css; charset=utf-8";
	if (lower.endsWith(".json") || lower.endsWith(".canvas")) return "application/json; charset=utf-8";
	if (lower.endsWith(".png")) return "image/png";
	if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
	if (lower.endsWith(".gif")) return "image/gif";
	if (lower.endsWith(".webp")) return "image/webp";
	if (lower.endsWith(".pdf")) return "application/pdf";
	return "application/octet-stream";
}
