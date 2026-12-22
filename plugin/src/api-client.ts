import { requestUrl, type RequestUrlParam, type RequestUrlResponse } from "obsidian";
import { sha256Hex } from "./crypto";
import { normalizeServerUrl, sanitizeDeviceId, truncateErrorText } from "./format";
import type {
	ChunkProgressCallback,
	DeleteFileResult,
	MoveFileResult,
	PutFileResult,
	RemoteFileChange,
	RevisionInfo,
	SyncTransport,
} from "./sync-engine";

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

export class QuotaExceededApiError extends Error {
	readonly status = 507;

	constructor(message: string) {
		super(message);
		this.name = "QuotaExceededApiError";
	}
}

function createApiStatusError(status: number, message: string): Error {
	if (status === 507) {
		return new QuotaExceededApiError(message);
	}
	return new Error(message);
}

async function requestWithRetry(
	params: RequestUrlParam,
	maxRetries = 2,
): Promise<RequestUrlResponse> {
	let lastError: unknown;
	for (let attempt = 0; attempt <= maxRetries; attempt++) {
		try {
			const res = await requestUrl({ ...params, throw: false });
			if (
				(res.status === 429 || (res.status >= 500 && res.status !== 507)) &&
				attempt < maxRetries
			) {
				await sleep(Math.min(4000, 500 * Math.pow(2, attempt)));
				continue;
			}
			return res;
		} catch (err) {
			lastError = err;
			if (attempt < maxRetries) {
				await sleep(Math.min(4000, 500 * Math.pow(2, attempt)));
				continue;
			}
		}
	}
	throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => window.setTimeout(resolve, ms));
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

export class CloudSyncApiClient implements SyncTransport {
	private readonly rawServerUrl: string;
	private readonly sanitizedDeviceId: string;

	constructor(
		serverUrl: string,
		private readonly syncToken: string,
		deviceId: string,
	) {
		this.rawServerUrl = serverUrl;
		this.sanitizedDeviceId = sanitizeDeviceId(deviceId);
	}

	private getBaseUrl(): string {
		return normalizeServerUrl(this.rawServerUrl);
	}

	private authHeaders(extra?: Record<string, string>): Record<string, string> {
		return {
			Authorization: `Bearer ${this.syncToken}`,
			"X-Device-Id": this.sanitizedDeviceId,
			...extra,
		};
	}

	async checkStatus(): Promise<{ ok: boolean; latestSeq: number }> {
		const baseUrl = this.getBaseUrl();
		const res = await requestWithRetry({
			url: `${baseUrl}/sync/status`,
			method: "GET",
			headers: this.authHeaders(),
		});
		if (res.status < 200 || res.status >= 300) {
			throw new Error(`Status check failed (${res.status}): ${truncateErrorText(res.text)}`);
		}
		return res.json as { ok: boolean; latestSeq: number };
	}

	async getChanges(sinceSeq: number): Promise<{
		latestSeq: number;
		hasMore: boolean;
		changes: RemoteFileChange[];
	}> {
		const baseUrl = this.getBaseUrl();
		const res = await requestWithRetry({
			url: `${baseUrl}/sync/changes?since=${sinceSeq}&limit=500`,
			method: "GET",
			headers: this.authHeaders(),
		});
		if (res.status < 200 || res.status >= 300) {
			throw new Error(`Fetch changes failed (${res.status}): ${truncateErrorText(res.text)}`);
		}
		return res.json as { latestSeq: number; hasMore: boolean; changes: RemoteFileChange[] };
	}

	async downloadFile(
		path: string,
		options?: {
			expectedSize?: number;
			expectedSha256?: string;
			onChunkProgress?: ChunkProgressCallback;
		},
	): Promise<ArrayBuffer> {
		const baseUrl = this.getBaseUrl();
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
			const out = new Uint8Array(expectedSize);
			let lockedVersion: string | undefined;
			let lockedSha256: string | undefined;

			for (let chunkIdx = 0; chunkIdx < totalChunks; chunkIdx++) {
				const start = chunkIdx * DEFAULT_CHUNK_BYTES;
				const end = Math.min(start + DEFAULT_CHUNK_BYTES - 1, expectedSize - 1);
				const expectedChunkLength = end - start + 1;
				const res = await requestWithRetry(
					{
						url: `${baseUrl}/sync/file?path=${encodeURIComponent(path)}`,
						method: "GET",
						headers: this.authHeaders({ Range: `bytes=${start}-${end}` }),
					},
					3,
				);
				if (chunkIdx === 0 && res.status === 200) {
					const headerSha = getHeaderValue(res.headers, "x-vault-sha256");
					return verifyIntegrity(res.arrayBuffer, headerSha);
				}
				if (res.status !== 206 && (res.status < 200 || res.status >= 300)) {
					throw new Error(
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
				if (start + chunkBytes.byteLength > out.byteLength) {
					throw new Error(`Chunk download exceeded expected file size for ${path}`);
				}
				out.set(chunkBytes, start);
				options?.onChunkProgress?.(chunkIdx + 1, totalChunks);
			}
			return verifyIntegrity(out.buffer, lockedSha256);
		}

		const res = await requestWithRetry({
			url: `${baseUrl}/sync/file?path=${encodeURIComponent(path)}`,
			method: "GET",
			headers: this.authHeaders(),
		});
		if (res.status < 200 || res.status >= 300) {
			throw new Error(`Download failed (${res.status}) for ${path}: ${truncateErrorText(res.text)}`);
		}
		return verifyIntegrity(res.arrayBuffer, getHeaderValue(res.headers, "x-vault-sha256"));
	}

	async putFile(
		path: string,
		data: ArrayBuffer,
		baseVersion?: number,
		options?: { sha256?: string; onChunkProgress?: ChunkProgressCallback },
	): Promise<PutFileResult> {
		const baseUrl = this.getBaseUrl();
		if (data.byteLength > MULTIPART_THRESHOLD_BYTES) {
			return this.putMultipartFile(baseUrl, path, data, baseVersion, options);
		}
		const query = new URLSearchParams({ path });
		if (baseVersion !== undefined) {
			query.set("baseVersion", String(baseVersion));
		}
		const res = await requestWithRetry({
			url: `${baseUrl}/sync/file?${query.toString()}`,
			method: "PUT",
			headers: this.authHeaders({ "Content-Type": guessUploadContentType(path) }),
			body: data,
		});
		if (res.status === 409) {
			const body = res.json as { current?: RemoteFileChange | null };
			return { status: "conflict", current: body.current ?? null };
		}
		if (res.status < 200 || res.status >= 300) {
			throw createApiStatusError(
				res.status,
				`Upload failed (${res.status}) for ${path}: ${truncateErrorText(res.text)}`,
			);
		}
		const body = res.json as { file: RemoteFileChange; unchanged: boolean };
		return { status: "ok", file: body.file, unchanged: body.unchanged };
	}

	private async abortMultipart(baseUrl: string, path: string, uploadId: string): Promise<void> {
		await requestWithRetry(
			{
				url: `${baseUrl}/sync/multipart/abort`,
				method: "POST",
				headers: this.authHeaders({ "Content-Type": "application/json" }),
				body: JSON.stringify({ path, uploadId }),
			},
			1,
		);
	}

	private async putMultipartFile(
		baseUrl: string,
		path: string,
		data: ArrayBuffer,
		baseVersion?: number,
		options?: { sha256?: string; onChunkProgress?: ChunkProgressCallback },
	): Promise<PutFileResult> {
		const sha256 = options?.sha256 ?? (await sha256Hex(data));
		const contentType = guessUploadContentType(path);

		const startRes = await requestWithRetry({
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
		});
		if (startRes.status === 409) {
			const body = startRes.json as { current?: RemoteFileChange | null };
			return { status: "conflict", current: body.current ?? null };
		}
		if (startRes.status < 200 || startRes.status >= 300) {
			throw createApiStatusError(
				startRes.status,
				`Multipart start failed (${startRes.status}) for ${path}: ${truncateErrorText(startRes.text)}`,
			);
		}

		const started = startRes.json as
			| { unchanged: true; file: RemoteFileChange }
			| { unchanged: false; uploadId: string; partSize: number };
		if (started.unchanged) {
			return { status: "ok", file: started.file, unchanged: true };
		}

		const uploadId = started.uploadId;
		const partSize = started.partSize > 0 ? started.partSize : DEFAULT_CHUNK_BYTES;
		const totalParts = Math.ceil(data.byteLength / partSize);
		const parts: Array<{ partNumber: number; etag: string }> = [];

		try {
			for (let idx = 0; idx < totalParts; idx++) {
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
					3,
				);
				if (partRes.status < 200 || partRes.status >= 300) {
					throw createApiStatusError(
						partRes.status,
						`Multipart part ${partNumber}/${totalParts} failed (${partRes.status}) for ${path}: ${truncateErrorText(partRes.text)}`,
					);
				}
				const uploaded = partRes.json as { partNumber: number; etag: string };
				parts.push(uploaded);
				options?.onChunkProgress?.(partNumber, totalParts);
			}

			const completeRes = await requestWithRetry({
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
			});
			if (completeRes.status === 409) {
				const body = completeRes.json as { current?: RemoteFileChange | null };
				return { status: "conflict", current: body.current ?? null };
			}
			if (completeRes.status < 200 || completeRes.status >= 300) {
				throw createApiStatusError(
					completeRes.status,
					`Multipart complete failed (${completeRes.status}) for ${path}: ${truncateErrorText(completeRes.text)}`,
				);
			}
			const completed = completeRes.json as { file: RemoteFileChange; unchanged: boolean };
			return { status: "ok", file: completed.file, unchanged: completed.unchanged };
		} catch (err) {
			await this.abortMultipart(baseUrl, path, uploadId).catch(() => {});
			throw err;
		}
	}

	async deleteFile(path: string, baseVersion?: number): Promise<DeleteFileResult> {
		const baseUrl = this.getBaseUrl();
		const query = new URLSearchParams({ path });
		if (baseVersion !== undefined) {
			query.set("baseVersion", String(baseVersion));
		}
		const res = await requestWithRetry({
			url: `${baseUrl}/sync/file?${query.toString()}`,
			method: "DELETE",
			headers: this.authHeaders(),
		});
		if (res.status === 409) {
			const body = res.json as { current?: RemoteFileChange | null };
			return { status: "conflict", current: body.current ?? null };
		}
		if (res.status < 200 || res.status >= 300) {
			throw new Error(`Delete failed (${res.status}) for ${path}: ${truncateErrorText(res.text)}`);
		}
		const body = res.json as { file: RemoteFileChange | null; alreadyDeleted: boolean };
		return { status: "ok", file: body.file, alreadyDeleted: body.alreadyDeleted };
	}

	async moveFile(
		fromPath: string,
		toPath: string,
		expectedFromVersion?: number,
	): Promise<MoveFileResult> {
		const baseUrl = this.getBaseUrl();
		const res = await requestWithRetry({
			url: `${baseUrl}/sync/move`,
			method: "POST",
			headers: this.authHeaders({ "Content-Type": "application/json" }),
			body: JSON.stringify({
				fromPath,
				toPath,
				...(expectedFromVersion !== undefined ? { expectedFromVersion } : {}),
			}),
		});
		if (res.status === 409) {
			const body = res.json as { current?: RemoteFileChange | null };
			return { status: "conflict", current: body.current ?? null };
		}
		if (res.status < 200 || res.status >= 300) {
			throw createApiStatusError(
				res.status,
				`Move failed (${res.status}) for ${fromPath} -> ${toPath}: ${truncateErrorText(res.text)}`,
			);
		}
		const body = res.json as { from: RemoteFileChange | null; to: RemoteFileChange };
		return { status: "ok", from: body.from, to: body.to };
	}

	async listRevisions(path: string): Promise<RevisionInfo[]> {
		const baseUrl = this.getBaseUrl();
		const res = await requestWithRetry({
			url: `${baseUrl}/sync/revisions?path=${encodeURIComponent(path)}`,
			method: "GET",
			headers: this.authHeaders(),
		});
		if (res.status < 200 || res.status >= 300) {
			throw new Error(
				`List revisions failed (${res.status}) for ${path}: ${truncateErrorText(res.text)}`,
			);
		}
		const body = res.json as { revisions?: RevisionInfo[] };
		return body.revisions ?? [];
	}

	async getRevisionText(path: string, version: number): Promise<string | null> {
		const baseUrl = this.getBaseUrl();
		const query = new URLSearchParams({ path, version: String(version) });
		const res = await requestWithRetry({
			url: `${baseUrl}/sync/revision?${query.toString()}`,
			method: "GET",
			headers: this.authHeaders(),
		});
		if (res.status === 404) {
			return null;
		}
		if (res.status < 200 || res.status >= 300) {
			throw new Error(
				`Get revision v${version} failed (${res.status}) for ${path}: ${truncateErrorText(res.text)}`,
			);
		}
		return res.text;
	}

	async restoreRevision(path: string, version: number): Promise<RemoteFileChange> {
		const baseUrl = this.getBaseUrl();
		const res = await requestWithRetry({
			url: `${baseUrl}/sync/restore`,
			method: "POST",
			headers: this.authHeaders({ "Content-Type": "application/json" }),
			body: JSON.stringify({ path, version }),
		});
		if (res.status < 200 || res.status >= 300) {
			throw createApiStatusError(
				res.status,
				`Restore v${version} failed (${res.status}) for ${path}: ${truncateErrorText(res.text)}`,
			);
		}
		const body = res.json as { file: RemoteFileChange };
		return body.file;
	}

	async issueWsTicket(): Promise<string> {
		const baseUrl = this.getBaseUrl();
		const res = await requestWithRetry(
			{
				url: `${baseUrl}/sync/ws-ticket`,
				method: "POST",
				headers: this.authHeaders(),
			},
			0,
		);
		if (res.status < 200 || res.status >= 300) {
			throw new Error(`Issue WS ticket failed (${res.status}): ${truncateErrorText(res.text)}`);
		}
		const body = res.json as { ticket?: string };
		if (!body.ticket) {
			throw new Error("Server returned empty WebSocket ticket");
		}
		return body.ticket;
	}

	async getR2Usage(forceRefresh = false): Promise<R2UsageInfo> {
		const baseUrl = this.getBaseUrl();
		const suffix = forceRefresh ? "?refresh=1" : "";
		const res = await requestWithRetry({
			url: `${baseUrl}/sync/r2-usage${suffix}`,
			method: "GET",
			headers: this.authHeaders(),
		});
		if (res.status < 200 || res.status >= 300) {
			throw new Error(`Fetch R2 usage failed (${res.status}): ${truncateErrorText(res.text)}`);
		}
		return res.json as R2UsageInfo;
	}

	async setR2QuotaPolicy(policy: { quotaStopPercent?: number; quotaGb?: number }): Promise<void> {
		const baseUrl = this.getBaseUrl();
		const res = await requestWithRetry({
			url: `${baseUrl}/sync/r2-quota-policy`,
			method: "PUT",
			headers: this.authHeaders({ "Content-Type": "application/json" }),
			body: JSON.stringify(policy),
		});
		if (res.status < 200 || res.status >= 300) {
			throw new Error(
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
