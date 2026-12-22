import { sha256Hex } from "./crypto";
import { hasControlCharacters, sanitizeDeviceId } from "./format";
import { tr } from "./i18n";
import { isMergeableTextFile, threeWayMerge } from "./merge";

const SMALL_FILE_CONCURRENCY_BYTES = 2 * 1024 * 1024;
const SMALL_FILE_CONCURRENCY = 4;

async function runWithConcurrency<T>(
	items: readonly T[],
	concurrency: number,
	worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
	if (items.length === 0) return;
	const limit = Math.max(1, Math.min(concurrency, items.length));
	let nextIndex = 0;
	await Promise.all(
		Array.from({ length: limit }, async () => {
			while (true) {
				const idx = nextIndex++;
				if (idx >= items.length) return;
				const item = items[idx];
				if (item === undefined) return;
				await worker(item, idx);
			}
		}),
	);
}

export interface SyncedFileEntry {
	sha256: string;
	version: number;
	size: number;
	localMtime?: number;
}

export interface SyncState {
	lastSeq: number;
	syncedFiles: Record<string, SyncedFileEntry>;
}

export interface RemoteFileChange {
	path: string;
	sha256: string;
	size: number;
	content_type: string;
	version: number;
	seq: number;
	deleted: number;
	updated_at: number;
	updated_by: string;
}

export interface RevisionInfo {
	id: number;
	path: string;
	version: number;
	sha256: string;
	size: number;
	reason: string;
	created_at: number;
	created_by: string;
}

export interface LocalFileEntry {
	path: string;
	size?: number;
	mtime?: number;
}

export interface SyncVaultIO {
	listFiles(): Promise<string[]>;
	listEntries?(): Promise<LocalFileEntry[]>;
	stat?(path: string): Promise<{ size: number; mtime: number } | null>;
	exists(path: string): Promise<boolean>;
	readBinary(path: string): Promise<ArrayBuffer>;
	writeBinary(path: string, data: ArrayBuffer): Promise<void>;
	remove(path: string): Promise<void>;
}

export type ChunkProgressCallback = (done: number, total: number) => void;

export type PutFileResult =
	| { status: "ok"; file: RemoteFileChange; unchanged: boolean }
	| { status: "conflict"; current: RemoteFileChange | null };

export type DeleteFileResult =
	| { status: "ok"; file: RemoteFileChange | null; alreadyDeleted: boolean }
	| { status: "conflict"; current: RemoteFileChange | null };

export type MoveFileResult =
	| { status: "ok"; from: RemoteFileChange | null; to: RemoteFileChange }
	| { status: "conflict"; current: RemoteFileChange | null };

export interface SyncTransport {
	getChanges(sinceSeq: number): Promise<{
		latestSeq: number;
		hasMore: boolean;
		changes: RemoteFileChange[];
	}>;
	downloadFile(
		path: string,
		options?: { expectedSize?: number; expectedSha256?: string; onChunkProgress?: ChunkProgressCallback },
	): Promise<ArrayBuffer>;
	putFile(
		path: string,
		data: ArrayBuffer,
		baseVersion?: number,
		options?: { sha256?: string; onChunkProgress?: ChunkProgressCallback },
	): Promise<PutFileResult>;
	deleteFile(path: string, baseVersion?: number): Promise<DeleteFileResult>;
	moveFile?(fromPath: string, toPath: string, expectedFromVersion?: number): Promise<MoveFileResult>;
	getRevisionText?(path: string, version: number): Promise<string | null>;
}

export interface SyncChangedFile {
	action: "pull" | "push" | "move" | "merge" | "delete_local" | "delete_remote" | "conflict";
	path: string;
}

export type SyncLogLevel = "info" | "warn" | "error";

export interface SyncStats {
	pulled: number;
	pushed: number;
	moved: number;
	merged: number;
	deletedLocal: number;
	deletedRemote: number;
	conflicts: number;
	skippedTooLarge: number;
	quotaBlocked?: boolean;
	errors: Array<{ path: string; message: string }>;
	latestSeq: number;
	changedFiles?: SyncChangedFile[];
}

export interface SyncProgressEvent {
	phase: "connecting" | "pulling" | "deleting" | "pushing" | "done" | "error";
	current: number;
	total: number;
	currentPath?: string;
	chunkCurrent?: number;
	chunkTotal?: number;
	stats: SyncStats;
}

export interface SyncTransferEvent {
	state: "start" | "progress" | "end";
	direction: "upload" | "download";
	path: string;
	sizeBytes: number;
	chunkCurrent?: number;
	chunkTotal?: number;
}

const PROTECTED_SHORT_ALIAS_REGEX = /^(?:obsidi~\d+|trash~\d+|_versi~\d+)$/i;

const MASS_DELETE_MIN_TRACKED = 10;
const MASS_DELETE_RATIO_THRESHOLD = 0.5;

function isQuotaExceededError(err: unknown): boolean {
	if (!err || typeof err !== "object") return false;
	const rec = err as { status?: unknown; name?: unknown };
	return rec.status === 507 || rec.name === "QuotaExceededApiError";
}

class ConcurrentLocalEditError extends Error {
	constructor(path: string) {
		super(
			tr(
				`同步期间本地文件发生变更，延后至下一轮处理：${path}`,
				`Local file changed concurrently during sync of ${path}; deferring to next cycle`,
			),
		);
		this.name = "ConcurrentLocalEditError";
	}
}

export class MassDeleteGuardError extends Error {
	readonly direction: "remote" | "local";
	readonly deleteCount: number;
	readonly trackedCount: number;
	readonly samplePaths: string[];

	constructor(info: {
		direction: "remote" | "local";
		deleteCount: number;
		trackedCount: number;
		samplePaths: string[];
	}) {
		const who = info.direction === "remote" ? tr("云端", "remote") : tr("本地", "local");
		super(
			tr(
				`检测到${who}异常批量删除：即将删除 ${info.deleteCount}/${info.trackedCount} 个已同步文件（达到或超过 50%），已触发防误删保护。`,
				`Mass deletion detected (${who}): ${info.deleteCount}/${info.trackedCount} tracked files (>= 50%) would be deleted; safety guard paused sync.`,
			),
		);
		this.name = "MassDeleteGuardError";
		this.direction = info.direction;
		this.deleteCount = info.deleteCount;
		this.trackedCount = info.trackedCount;
		this.samplePaths = info.samplePaths;
	}
}

function shouldTripMassDeleteGuard(deleteCount: number, trackedCount: number): boolean {
	return (
		trackedCount >= MASS_DELETE_MIN_TRACKED &&
		deleteCount / trackedCount >= MASS_DELETE_RATIO_THRESHOLD
	);
}

export function normalizeVaultRelPath(path: string): string {
	return path.normalize("NFC").replace(/\\/g, "/").replace(/^\/+/, "");
}

export function hasUnsafePathSegment(normalized: string): boolean {
	const nfc = normalized.normalize("NFC");
	if (hasControlCharacters(nfc)) {
		return true;
	}
	const segments = nfc.split("/");
	for (const seg of segments) {
		if (
			!seg ||
			seg === "." ||
			seg === ".." ||
			seg.includes(":") ||
			seg.endsWith(".") ||
			seg.endsWith(" ")
		) {
			return true;
		}
		if (PROTECTED_SHORT_ALIAS_REGEX.test(seg)) {
			return true;
		}
	}
	return false;
}

export function shouldIgnorePath(
	path: string,
	ignoredPatterns: string[],
	options?: { configDir?: string },
): boolean {
	const normalized = normalizeVaultRelPath(path);
	if (!normalized || hasUnsafePathSegment(normalized)) {
		return true;
	}
	const lower = normalized.toLowerCase();
	if (lower === ".trash" || lower.startsWith(".trash/")) {
		return true;
	}
	if (lower === ".obsidian" || lower.startsWith(".obsidian/")) {
		return true;
	}
	if (options?.configDir) {
		const configLower = normalizeVaultRelPath(options.configDir).replace(/\/+$/, "").toLowerCase();
		if (
			configLower &&
			configLower !== "." &&
			configLower !== ".obsidian" &&
			(lower === configLower || lower.startsWith(`${configLower}/`))
		) {
			return true;
		}
	}
	for (const raw of ignoredPatterns) {
		const pattern = normalizeVaultRelPath(raw.trim()).toLowerCase();
		if (!pattern) continue;
		if (pattern.endsWith("/")) {
			if (lower.startsWith(pattern) || lower === pattern.slice(0, -1)) {
				return true;
			}
		} else if (lower === pattern || lower.startsWith(`${pattern}/`)) {
			return true;
		}
	}
	return false;
}

export function buildConflictPath(originalPath: string, deviceId: string, now = new Date()): string {
	const pad = (n: number) => String(n).padStart(2, "0");
	const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
	const safeDevice = sanitizeDeviceId(deviceId, "device").replace(/[^A-Za-z0-9_-]/g, "") || "device";
	const slashIdx = originalPath.lastIndexOf("/");
	const dir = slashIdx >= 0 ? originalPath.slice(0, slashIdx + 1) : "";
	const filename = slashIdx >= 0 ? originalPath.slice(slashIdx + 1) : originalPath;
	const dotIdx = filename.lastIndexOf(".");
	if (dotIdx > 0) {
		const stem = filename.slice(0, dotIdx);
		const ext = filename.slice(dotIdx);
		return `${dir}${stem} (conflict ${safeDevice} ${stamp})${ext}`;
	}
	return `${dir}${filename} (conflict ${safeDevice} ${stamp})`;
}

function isPriorityTextFile(path: string): boolean {
	const lower = path.toLowerCase();
	return lower.endsWith(".md") || lower.endsWith(".canvas") || lower.endsWith(".txt");
}

function hasStatChanged(
	before: { size: number; mtime: number } | null | undefined,
	after: { size: number; mtime: number } | null,
): boolean {
	if (before === undefined) return false;
	if (before === null) return after !== null;
	if (after === null) return true;
	return before.size !== after.size || before.mtime !== after.mtime;
}

export class SyncEngine {
	constructor(
		private readonly vault: SyncVaultIO,
		private readonly transport: SyncTransport,
		private readonly options: {
			deviceId: string;
			ignoredPaths: string[];
			mode?: "full" | "pull-only";
			configDir?: string;
			pendingRenames?: Map<string, string>;
			allowMassDelete?: boolean;
			blockUploads?: boolean;
			forcePullPaths?: ReadonlySet<string>;
			maxFileSizeBytes?: number;
			isAborted?: () => boolean;
			onQuotaExceeded?: () => void;
			onProgress?: (state: SyncState) => Promise<void> | void;
			onStatus?: (event: SyncProgressEvent) => void;
			onTransfer?: (event: SyncTransferEvent) => void;
			onLog?: (msg: string, level?: SyncLogLevel) => void;
		},
	) {}

	private recordChanged(stats: SyncStats, action: SyncChangedFile["action"], path: string): void {
		if (!stats.changedFiles) {
			stats.changedFiles = [];
		}
		if (stats.changedFiles.length < 30) {
			stats.changedFiles.push({ action, path });
		}
	}

	private isAborted(): boolean {
		return Boolean(this.options.isAborted?.());
	}

	private log(msg: string, level: SyncLogLevel = "info"): void {
		this.options.onLog?.(msg, level);
	}

	private emitStatus(
		phase: SyncProgressEvent["phase"],
		current: number,
		total: number,
		stats: SyncStats,
		currentPath?: string,
		chunkCurrent?: number,
		chunkTotal?: number,
	): void {
		this.options.onStatus?.({
			phase,
			current,
			total,
			currentPath,
			chunkCurrent,
			chunkTotal,
			stats: { ...stats, errors: [...stats.errors] },
		});
	}

	private downloadWithTracking(
		path: string,
		options?: {
			expectedSize?: number;
			expectedSha256?: string;
			onChunkProgress?: ChunkProgressCallback;
		},
	): Promise<ArrayBuffer> {
		const sizeBytes = options?.expectedSize ?? 0;
		const onTransfer = this.options.onTransfer;
		if (!onTransfer) {
			return this.transport.downloadFile(path, options);
		}
		onTransfer({ state: "start", direction: "download", path, sizeBytes });
		const innerProgress = options?.onChunkProgress;
		const wrappedOptions = {
			...options,
			onChunkProgress: (done: number, total: number) => {
				innerProgress?.(done, total);
				onTransfer({
					state: "progress",
					direction: "download",
					path,
					sizeBytes,
					chunkCurrent: done,
					chunkTotal: total,
				});
			},
		};
		try {
			return this.transport.downloadFile(path, wrappedOptions).finally(() => {
				onTransfer({ state: "end", direction: "download", path, sizeBytes });
			});
		} catch (err) {
			onTransfer({ state: "end", direction: "download", path, sizeBytes });
			throw err;
		}
	}

	private uploadWithTracking(
		path: string,
		data: ArrayBuffer,
		baseVersion?: number,
		options?: { sha256?: string; onChunkProgress?: ChunkProgressCallback },
	): Promise<PutFileResult> {
		const sizeBytes = data.byteLength;
		const onTransfer = this.options.onTransfer;
		if (!onTransfer) {
			return this.transport.putFile(path, data, baseVersion, options);
		}
		onTransfer({ state: "start", direction: "upload", path, sizeBytes });
		const innerProgress = options?.onChunkProgress;
		const wrappedOptions = {
			...options,
			onChunkProgress: (done: number, total: number) => {
				innerProgress?.(done, total);
				onTransfer({
					state: "progress",
					direction: "upload",
					path,
					sizeBytes,
					chunkCurrent: done,
					chunkTotal: total,
				});
			},
		};
		try {
			return this.transport.putFile(path, data, baseVersion, wrappedOptions).finally(() => {
				onTransfer({ state: "end", direction: "upload", path, sizeBytes });
			});
		} catch (err) {
			onTransfer({ state: "end", direction: "upload", path, sizeBytes });
			throw err;
		}
	}

	private async checkpoint(state: SyncState): Promise<void> {
		if (this.isAborted()) return;
		if (this.options.onProgress) {
			await this.options.onProgress({
				lastSeq: state.lastSeq,
				syncedFiles: { ...state.syncedFiles },
			});
		}
	}

	private async getLocalStat(path: string): Promise<{ size: number; mtime: number } | null> {
		if (!this.vault.stat) return null;
		return this.vault.stat(path);
	}

	private async tryThreeWayMerge(input: {
		path: string;
		localBytes: ArrayBuffer;
		expectedStat?: { size: number; mtime: number } | null;
		remoteBytes: ArrayBuffer;
		remoteVersion: number;
		baseVersion: number;
		nextState: SyncState;
		stats: SyncStats;
		pullFailed: boolean;
		uploadsBlocked?: boolean;
		onQuotaBlocked?: () => void;
		onSeqCommitted?: (seq: number) => void;
	}): Promise<boolean> {
		if (
			input.uploadsBlocked ||
			!isMergeableTextFile(input.path) ||
			!this.transport.getRevisionText ||
			input.baseVersion < 1
		) {
			return false;
		}
		const baseText = await this.transport.getRevisionText(input.path, input.baseVersion);
		if (baseText === null || this.isAborted()) return false;

		const prePutStat = await this.getLocalStat(input.path);
		if (hasStatChanged(input.expectedStat, prePutStat)) {
			throw new ConcurrentLocalEditError(input.path);
		}

		const decoder = new TextDecoder("utf-8", { fatal: true });
		let localText: string;
		let remoteText: string;
		try {
			localText = decoder.decode(new Uint8Array(input.localBytes));
			remoteText = decoder.decode(new Uint8Array(input.remoteBytes));
		} catch {
			return false;
		}
		const mergeResult = threeWayMerge(baseText, localText, remoteText);
		if (mergeResult.hasConflict) return false;

		const encoded = new TextEncoder().encode(mergeResult.merged);
		const mergedBuf = encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength);
		const mergedSha = await sha256Hex(mergedBuf);
		let putRes: PutFileResult;
		try {
			putRes = await this.uploadWithTracking(input.path, mergedBuf, input.remoteVersion, {
				sha256: mergedSha,
			});
		} catch (err) {
			if (isQuotaExceededError(err)) {
				input.onQuotaBlocked?.();
				return false;
			}
			throw err;
		}
		if (putRes.status !== "ok") {
			return false;
		}

		const postPutStat = await this.getLocalStat(input.path);
		if (hasStatChanged(input.expectedStat, postPutStat)) {
			if (postPutStat !== null) {
				const latestLocal = await this.vault.readBinary(input.path);
				const conflictCopy = buildConflictPath(input.path, this.options.deviceId);
				await this.vault.writeBinary(conflictCopy, latestLocal);
				input.stats.conflicts++;
				this.recordChanged(input.stats, "conflict", conflictCopy);
				this.log(
					tr(
						`⚠ 合并期间本地文件变更，已保留副本：${conflictCopy}`,
						`⚠ Local file changed during merge; conflict copy saved: ${conflictCopy}`,
					),
					"warn",
				);
			}
		}

		await this.vault.writeBinary(input.path, mergedBuf);
		const afterStat = await this.getLocalStat(input.path);
		input.nextState.syncedFiles[input.path] = {
			sha256: putRes.file.sha256,
			version: putRes.file.version,
			size: putRes.file.size,
			...(afterStat ? { localMtime: afterStat.mtime } : {}),
		};
		if (input.onSeqCommitted) {
			input.onSeqCommitted(putRes.file.seq);
		} else if (!input.pullFailed && putRes.file.seq === input.nextState.lastSeq + 1) {
			input.nextState.lastSeq = putRes.file.seq;
		}
		input.stats.merged++;
		this.recordChanged(input.stats, "merge", input.path);
		this.log(
			tr(
				`⇄ 三方合并：${input.path} (v${putRes.file.version})`,
				`⇄ 3-way merged: ${input.path} (v${putRes.file.version})`,
			),
			"info",
		);
		return true;
	}

	async runSync(state: SyncState): Promise<{ nextState: SyncState; stats: SyncStats }> {
		const maxFileSizeBytes = this.options.maxFileSizeBytes ?? 200 * 1024 * 1024;
		const ignoreOpts = {
			configDir: this.options.configDir,
		};
		const nextState: SyncState = {
			lastSeq: state.lastSeq,
			syncedFiles: { ...state.syncedFiles },
		};
		const stats: SyncStats = {
			pulled: 0,
			pushed: 0,
			moved: 0,
			merged: 0,
			deletedLocal: 0,
			deletedRemote: 0,
			conflicts: 0,
			skippedTooLarge: 0,
			errors: [],
			latestSeq: nextState.lastSeq,
			changedFiles: [],
		};

		let uploadsBlocked = Boolean(this.options.blockUploads);
		let quotaNoticeLogged = false;
		const markQuotaBlocked = (fromServer = false) => {
			uploadsBlocked = true;
			stats.quotaBlocked = true;
			if (!quotaNoticeLogged) {
				quotaNoticeLogged = true;
				this.log(
					tr(
						"R2 额度已达保护上限：已暂停本次上传，仅执行云端拉取与删除同步。",
						"R2 quota protection limit reached: uploads paused for this run (pulls and deletions still proceed).",
					),
					"warn",
				);
			}
			if (fromServer) {
				this.options.onQuotaExceeded?.();
			}
		};

		this.emitStatus("connecting", 0, 0, stats);

		// 1. Pull phase: consume incremental changes from D1 cursor.
		let cursor = nextState.lastSeq;
		let hasMore = true;
		const remoteChanges = new Map<string, RemoteFileChange>();

		while (hasMore) {
			if (this.isAborted()) {
				return { nextState, stats };
			}
			const page = await this.transport.getChanges(cursor);
			let pageMaxSeq = cursor;
			for (const ch of page.changes) {
				remoteChanges.set(ch.path, ch);
				if (ch.seq > pageMaxSeq) pageMaxSeq = ch.seq;
			}
			if (page.hasMore) {
				if (page.changes.length === 0 || pageMaxSeq <= cursor) {
					break;
				}
				cursor = pageMaxSeq;
			} else {
				cursor = Math.max(pageMaxSeq, page.latestSeq);
			}
			hasMore = page.hasMore;
		}

		const pullTotal = remoteChanges.size;
		const initialTrackedCount = Object.keys(nextState.syncedFiles).length;
		if (!this.options.allowMassDelete) {
			const remoteDeletes = [...remoteChanges.values()].filter(
				(ch) =>
					ch.deleted === 1 &&
					Boolean(nextState.syncedFiles[ch.path]) &&
					!shouldIgnorePath(ch.path, this.options.ignoredPaths, ignoreOpts),
			);
			if (shouldTripMassDeleteGuard(remoteDeletes.length, initialTrackedCount)) {
				throw new MassDeleteGuardError({
					direction: "remote",
					deleteCount: remoteDeletes.length,
					trackedCount: initialTrackedCount,
					samplePaths: remoteDeletes.slice(0, 5).map((c) => c.path),
				});
			}
		}

		let pullIndex = 0;
		let pullFailed = false;
		const deferredPaths = new Set<string>();
		const processPullChange = async (change: RemoteFileChange): Promise<void> => {
			if (this.isAborted()) {
				pullFailed = true;
				return;
			}
			const currentPullIndex = ++pullIndex;
			this.emitStatus("pulling", currentPullIndex, pullTotal, stats, change.path);

			if (shouldIgnorePath(change.path, this.options.ignoredPaths, ignoreOpts)) {
				return;
			}

			try {
				const prev = nextState.syncedFiles[change.path];
				const localExists = await this.vault.exists(change.path);
				const st = localExists ? await this.getLocalStat(change.path) : null;
				const cacheHit = Boolean(
					prev &&
						st &&
						prev.localMtime !== undefined &&
						prev.localMtime === st.mtime &&
						prev.size === st.size,
				);
				let localBytes: ArrayBuffer | null = null;
				let localHash: string | null = null;
				if (localExists) {
					if (cacheHit && prev) {
						localHash = prev.sha256;
					} else {
						localBytes = await this.vault.readBinary(change.path);
						localHash = await sha256Hex(localBytes);
					}
				}

				if (change.deleted === 1) {
					if (localExists && localHash !== null) {
						if (prev && localHash === prev.sha256) {
							const nowStat = await this.getLocalStat(change.path);
							if (hasStatChanged(st, nowStat)) {
								throw new ConcurrentLocalEditError(change.path);
							}
							await this.vault.remove(change.path);
							delete nextState.syncedFiles[change.path];
							stats.deletedLocal++;
							this.recordChanged(stats, "delete_local", change.path);
							this.log(
								tr(
									`✕ 本地删除（云端已删）：${change.path}`,
									`✕ Deleted locally (removed remotely): ${change.path}`,
								),
							);
						} else {
							delete nextState.syncedFiles[change.path];
							this.log(
								tr(
									`保留本地已修改文件（云端已删除）：${change.path}`,
									`Kept locally modified file (deleted remotely): ${change.path}`,
								),
							);
						}
					} else {
						delete nextState.syncedFiles[change.path];
					}
					return;
				}

				if (maxFileSizeBytes > 0 && change.size > maxFileSizeBytes) {
					stats.skippedTooLarge++;
					this.log(
						tr(
							`跳过超限远端文件 (${change.size} B)：${change.path}`,
							`Skipped oversized remote file (${change.size} B): ${change.path}`,
						),
						"warn",
					);
					return;
				}

				const onPullChunk = (done: number, total: number) => {
					this.emitStatus("pulling", currentPullIndex, pullTotal, stats, change.path, done, total);
				};

				if (!localExists) {
					if (prev && change.version <= prev.version) {
						return;
					}
					const data = await this.downloadWithTracking(change.path, {
						expectedSize: change.size,
						expectedSha256: change.sha256,
						onChunkProgress: onPullChunk,
					});
					if (this.isAborted()) {
						pullFailed = true;
						return;
					}
					// Re-check local state after download to avoid overwriting files created concurrently.
					if (await this.vault.exists(change.path)) {
						const raceStat = await this.getLocalStat(change.path);
						const raceLocalBytes = await this.vault.readBinary(change.path);
						const confirmStat = await this.getLocalStat(change.path);
						if (hasStatChanged(raceStat, confirmStat)) {
							throw new ConcurrentLocalEditError(change.path);
						}
						const conflictCopy = buildConflictPath(change.path, this.options.deviceId);
						await this.vault.writeBinary(conflictCopy, raceLocalBytes);
						await this.vault.writeBinary(change.path, data);
						const afterStat = await this.getLocalStat(change.path);
						nextState.syncedFiles[change.path] = {
							sha256: change.sha256,
							version: change.version,
							size: change.size,
							...(afterStat ? { localMtime: afterStat.mtime } : {}),
						};
						stats.conflicts++;
						stats.pulled++;
						this.recordChanged(stats, "conflict", conflictCopy);
						this.log(
							tr(`⚠ 冲突已保留副本：${conflictCopy}`, `⚠ Conflict copy saved: ${conflictCopy}`),
							"warn",
						);
						return;
					}
					await this.vault.writeBinary(change.path, data);
					const afterStat = await this.getLocalStat(change.path);
					nextState.syncedFiles[change.path] = {
						sha256: change.sha256,
						version: change.version,
						size: change.size,
						...(afterStat ? { localMtime: afterStat.mtime } : {}),
					};
					stats.pulled++;
					this.recordChanged(stats, "pull", change.path);
					this.log(
						tr(
							`↓ 拉取新文件：${change.path} (v${change.version})`,
							`↓ Pulled new file: ${change.path} (v${change.version})`,
						),
					);
					return;
				}

				if (localHash === change.sha256) {
					const mtime = st?.mtime ?? prev?.localMtime;
					nextState.syncedFiles[change.path] = {
						sha256: change.sha256,
						version: change.version,
						size: change.size,
						...(mtime !== undefined ? { localMtime: mtime } : {}),
					};
					return;
				}

				if (prev && localHash === prev.sha256) {
					const preDownloadStat = st ?? (await this.getLocalStat(change.path));
					const data = await this.downloadWithTracking(change.path, {
						expectedSize: change.size,
						expectedSha256: change.sha256,
						onChunkProgress: onPullChunk,
					});
					if (this.isAborted()) {
						pullFailed = true;
						return;
					}
					const nowStat = await this.getLocalStat(change.path);
					if (!hasStatChanged(preDownloadStat, nowStat)) {
						await this.vault.writeBinary(change.path, data);
						const afterStat = await this.getLocalStat(change.path);
						nextState.syncedFiles[change.path] = {
							sha256: change.sha256,
							version: change.version,
							size: change.size,
							...(afterStat ? { localMtime: afterStat.mtime } : {}),
						};
						stats.pulled++;
						this.recordChanged(stats, "pull", change.path);
						this.log(
							tr(
								`↓ 拉取更新：${change.path} (v${change.version})`,
								`↓ Pulled update: ${change.path} (v${change.version})`,
							),
						);
						return;
					}
					if (nowStat === null) {
						throw new ConcurrentLocalEditError(change.path);
					}
					// Local file changed while downloading; fall through to 3-way merge or conflict copy.
					const raceBytes = await this.vault.readBinary(change.path);
					if (
						!this.options.forcePullPaths?.has(normalizeVaultRelPath(change.path)) &&
						(await this.tryThreeWayMerge({
							path: change.path,
							localBytes: raceBytes,
							expectedStat: nowStat,
							remoteBytes: data,
							remoteVersion: change.version,
							baseVersion: prev.version,
							nextState,
							stats,
							pullFailed,
							uploadsBlocked,
							onQuotaBlocked: () => markQuotaBlocked(true),
						}))
					) {
						return;
					}
					const confirmStat = await this.getLocalStat(change.path);
					if (hasStatChanged(nowStat, confirmStat)) {
						throw new ConcurrentLocalEditError(change.path);
					}
					const conflictCopy = buildConflictPath(change.path, this.options.deviceId);
					await this.vault.writeBinary(conflictCopy, raceBytes);
					await this.vault.writeBinary(change.path, data);
					const afterStat = await this.getLocalStat(change.path);
					nextState.syncedFiles[change.path] = {
						sha256: change.sha256,
						version: change.version,
						size: change.size,
						...(afterStat ? { localMtime: afterStat.mtime } : {}),
					};
					stats.conflicts++;
					stats.pulled++;
					this.recordChanged(stats, "conflict", conflictCopy);
					this.log(
						tr(
							`⚠ 下载期间本地变更冲突，已保留副本：${conflictCopy}`,
							`⚠ Local edit conflict during download; conflict copy saved: ${conflictCopy}`,
						),
						"warn",
					);
					return;
				}

				const preDownloadStat = st ?? (await this.getLocalStat(change.path));
				if (localBytes === null) {
					localBytes = await this.vault.readBinary(change.path);
				}
				const remoteData = await this.downloadWithTracking(change.path, {
					expectedSize: change.size,
					expectedSha256: change.sha256,
					onChunkProgress: onPullChunk,
				});
				if (this.isAborted()) {
					pullFailed = true;
					return;
				}
				const nowStat = await this.getLocalStat(change.path);
				if (hasStatChanged(preDownloadStat, nowStat)) {
					throw new ConcurrentLocalEditError(change.path);
				}
				if (
					prev &&
					!this.options.forcePullPaths?.has(normalizeVaultRelPath(change.path)) &&
					(await this.tryThreeWayMerge({
						path: change.path,
						localBytes,
						expectedStat: preDownloadStat,
						remoteBytes: remoteData,
						remoteVersion: change.version,
						baseVersion: prev.version,
						nextState,
						stats,
						pullFailed,
						uploadsBlocked,
						onQuotaBlocked: () => markQuotaBlocked(true),
					}))
				) {
					return;
				}
				const confirmStat = await this.getLocalStat(change.path);
				if (hasStatChanged(preDownloadStat, confirmStat)) {
					throw new ConcurrentLocalEditError(change.path);
				}
				const conflictCopy = buildConflictPath(change.path, this.options.deviceId);
				await this.vault.writeBinary(conflictCopy, localBytes);
				await this.vault.writeBinary(change.path, remoteData);
				const afterStat = await this.getLocalStat(change.path);
				nextState.syncedFiles[change.path] = {
					sha256: change.sha256,
					version: change.version,
					size: change.size,
					...(afterStat ? { localMtime: afterStat.mtime } : {}),
				};
				stats.conflicts++;
				stats.pulled++;
				this.recordChanged(stats, "conflict", conflictCopy);
				this.log(tr(`⚠ 冲突已保留副本：${conflictCopy}`, `⚠ Conflict copy saved: ${conflictCopy}`), "warn");
			} catch (err) {
				pullFailed = true;
				const msg = err instanceof Error ? err.message : String(err);
				if (err instanceof ConcurrentLocalEditError) {
					deferredPaths.add(change.path);
					this.log(msg, "warn");
					return;
				}
				stats.errors.push({ path: change.path, message: msg });
				this.log(tr(`拉取失败 ${change.path}: ${msg}`, `Pull failed for ${change.path}: ${msg}`), "error");
			}
		};

		const remoteDeletes: RemoteFileChange[] = [];
		const smallPulls: RemoteFileChange[] = [];
		const sequentialPulls: RemoteFileChange[] = [];
		const seenSmallPullLower = new Set<string>();
		for (const change of remoteChanges.values()) {
			if (change.deleted === 1) {
				remoteDeletes.push(change);
			} else if (
				change.size <= SMALL_FILE_CONCURRENCY_BYTES &&
				!seenSmallPullLower.has(change.path.toLowerCase())
			) {
				seenSmallPullLower.add(change.path.toLowerCase());
				smallPulls.push(change);
			} else {
				sequentialPulls.push(change);
			}
		}

		for (const change of remoteDeletes) {
			await processPullChange(change);
		}
		await runWithConcurrency(smallPulls, SMALL_FILE_CONCURRENCY, (change) =>
			processPullChange(change),
		);
		for (const change of sequentialPulls) {
			await processPullChange(change);
		}

		// Only advance cursor if every remote change processed cleanly, so failed pulls retry next sync.
		if (!pullFailed && !this.isAborted()) {
			nextState.lastSeq = cursor;
		}
		const pullMutated = remoteChanges.size > 0 || nextState.lastSeq !== state.lastSeq;
		if (pullMutated) {
			await this.checkpoint(nextState);
		}
		if (this.isAborted() || (this.options.mode === "pull-only" && deferredPaths.size === 0)) {
			stats.latestSeq = nextState.lastSeq;
			if (!this.isAborted()) {
				this.emitStatus("done", pullTotal, pullTotal, stats);
			}
			return { nextState, stats };
		}

		// 2. Push phase: scan local files vs syncedFiles baseline.
		const rawEntries: LocalFileEntry[] = this.vault.listEntries
			? await this.vault.listEntries()
			: (await this.vault.listFiles()).map((path) => ({ path }));

		const localEntries = rawEntries.filter(
			(e) =>
				!deferredPaths.has(e.path) &&
				!shouldIgnorePath(e.path, this.options.ignoredPaths, ignoreOpts),
		);
		const localSet = new Set(localEntries.map((e) => e.path));

		// Prioritize Markdown/text notes and smaller files first so giant attachments never block notes.
		localEntries.sort((a, b) => {
			const aText = isPriorityTextFile(a.path) ? 0 : 1;
			const bText = isPriorityTextFile(b.path) ? 0 : 1;
			if (aText !== bText) return aText - bText;
			const aSize = a.size ?? 0;
			const bSize = b.size ?? 0;
			if (aSize !== bSize) return aSize - bSize;
			return a.path.localeCompare(b.path);
		});

		// 2.0 Zero-bandwidth move/rename detection (pendingRenames + offline identical-size/sha256 fallback).
		const movedLocalTargets = new Set<string>();
		const precomputedHashes = new Map<string, string>();
		const precomputedBytes = new Map<string, ArrayBuffer>();
		if (this.transport.moveFile && !uploadsBlocked) {
			const deletedSet = new Set(
				Object.keys(nextState.syncedFiles).filter(
					(trackedPath) =>
						!deferredPaths.has(trackedPath) &&
						!localSet.has(trackedPath) &&
						!shouldIgnorePath(trackedPath, this.options.ignoredPaths, ignoreOpts),
				),
			);
			const entryByPath = new Map(localEntries.map((e) => [e.path, e]));
			const newEntries = localEntries.filter(
				(e) =>
					!nextState.syncedFiles[e.path] &&
					(maxFileSizeBytes === 0 || e.size === undefined || e.size <= maxFileSizeBytes),
			);
			const matchedFromPaths = new Set<string>();
			const matchedNewPaths = new Set<string>();
			const moveCandidates: Array<{ fromPath: string; entry: LocalFileEntry }> = [];

			const verifyHashMatch = async (fromPath: string, entry: LocalFileEntry): Promise<boolean> => {
				const prev = nextState.syncedFiles[fromPath];
				if (!prev) return false;
				if (entry.size !== undefined && entry.size !== prev.size) return false;
				let hash = precomputedHashes.get(entry.path);
				if (!hash) {
					const buf = await this.vault.readBinary(entry.path);
					precomputedBytes.set(entry.path, buf);
					if (maxFileSizeBytes > 0 && buf.byteLength > maxFileSizeBytes) return false;
					if (buf.byteLength !== prev.size) return false;
					hash = await sha256Hex(buf);
					precomputedHashes.set(entry.path, hash);
				}
				return hash === prev.sha256;
			};

			if (this.options.pendingRenames) {
				for (const [fromPath, toPath] of this.options.pendingRenames.entries()) {
					if (!deletedSet.has(fromPath) || matchedFromPaths.has(fromPath)) continue;
					if (nextState.syncedFiles[toPath] || matchedNewPaths.has(toPath)) continue;
					const entry = entryByPath.get(toPath);
					if (!entry) continue;
					try {
						if (await verifyHashMatch(fromPath, entry)) {
							matchedFromPaths.add(fromPath);
							matchedNewPaths.add(entry.path);
							moveCandidates.push({ fromPath, entry });
						}
					} catch {
						// Ignore read errors here; push/delete loops handle normal diagnostics
					}
				}
			}

			for (const fromPath of deletedSet) {
				if (matchedFromPaths.has(fromPath)) continue;
				const prev = nextState.syncedFiles[fromPath];
				if (!prev || prev.size <= 0) continue;
				const sizeMatches = newEntries.filter(
					(e) => !matchedNewPaths.has(e.path) && e.size === prev.size,
				);
				if (sizeMatches.length !== 1) continue;
				const candidate = sizeMatches[0];
				if (!candidate) continue;
				try {
					if (await verifyHashMatch(fromPath, candidate)) {
						matchedFromPaths.add(fromPath);
						matchedNewPaths.add(candidate.path);
						moveCandidates.push({ fromPath, entry: candidate });
					}
				} catch {
					// Ignore read errors here; push/delete loops handle normal diagnostics
				}
			}

			let moveIdx = 0;
			for (const { fromPath, entry } of moveCandidates) {
				if (this.isAborted()) {
					stats.latestSeq = nextState.lastSeq;
					return { nextState, stats };
				}
				moveIdx++;
				this.emitStatus("pushing", moveIdx, moveCandidates.length, stats, entry.path);
				try {
					const prev = nextState.syncedFiles[fromPath];
					if (!prev) continue;
					const moveRes = await this.transport.moveFile(fromPath, entry.path, prev.version);
					if (moveRes.status === "ok") {
						delete nextState.syncedFiles[fromPath];
						movedLocalTargets.add(entry.path);
						nextState.syncedFiles[entry.path] = {
							sha256: moveRes.to.sha256,
							version: moveRes.to.version,
							size: moveRes.to.size,
							...(entry.mtime !== undefined ? { localMtime: entry.mtime } : {}),
						};
						stats.moved++;
						this.recordChanged(stats, "move", entry.path);
						if (!pullFailed) {
							if (
								moveRes.from &&
								moveRes.from.seq === nextState.lastSeq + 1 &&
								moveRes.to.seq === nextState.lastSeq + 2
							) {
								nextState.lastSeq = moveRes.to.seq;
							} else if (moveRes.to.seq === nextState.lastSeq + 1) {
								nextState.lastSeq = moveRes.to.seq;
							}
						}
						this.log(
							tr(
								`➜ 服务端移动：${fromPath} → ${entry.path}`,
								`➜ Server move: ${fromPath} -> ${entry.path}`,
							),
						);
					}
				} catch (err) {
					if (isQuotaExceededError(err)) {
						markQuotaBlocked(true);
						break;
					}
					const msg = err instanceof Error ? err.message : String(err);
					this.log(
						tr(
							`移动降级为普通同步 (${fromPath} → ${entry.path})：${msg}`,
							`Move fell back to standard sync (${fromPath} -> ${entry.path}): ${msg}`,
						),
						"warn",
					);
				}
			}
			if (stats.moved > 0) {
				await this.checkpoint(nextState);
			}
		}

		// 2a. Push local deletions.
		const deletedCandidates = Object.keys(nextState.syncedFiles).filter(
			(trackedPath) =>
				!deferredPaths.has(trackedPath) &&
				!localSet.has(trackedPath) &&
				!shouldIgnorePath(trackedPath, this.options.ignoredPaths, ignoreOpts),
		);
		const trackedBeforeLocalDeletes = Object.keys(nextState.syncedFiles).length;
		if (
			!this.options.allowMassDelete &&
			shouldTripMassDeleteGuard(deletedCandidates.length, trackedBeforeLocalDeletes)
		) {
			throw new MassDeleteGuardError({
				direction: "local",
				deleteCount: deletedCandidates.length,
				trackedCount: trackedBeforeLocalDeletes,
				samplePaths: deletedCandidates.slice(0, 5),
			});
		}
		const deleteTotal = deletedCandidates.length;
		let deleteIndex = 0;

		for (const trackedPath of deletedCandidates) {
			if (this.isAborted()) {
				stats.latestSeq = nextState.lastSeq;
				return { nextState, stats };
			}
			deleteIndex++;
			this.emitStatus("deleting", deleteIndex, deleteTotal, stats, trackedPath);
			try {
				const prev = nextState.syncedFiles[trackedPath];
				if (!prev) continue;
				const delRes = await this.transport.deleteFile(trackedPath, prev.version);
				if (delRes.status === "ok") {
					delete nextState.syncedFiles[trackedPath];
					stats.deletedRemote++;
					this.recordChanged(stats, "delete_remote", trackedPath);
					if (!pullFailed && delRes.file && delRes.file.seq === nextState.lastSeq + 1) {
						nextState.lastSeq = delRes.file.seq;
					}
					this.log(
						tr(`✕ 云端删除（本地已删）：${trackedPath}`, `✕ Deleted remotely (removed locally): ${trackedPath}`),
					);
				} else {
					this.log(
						tr(
							`删除冲突 (${trackedPath})，将在下次同步协调`,
							`Delete conflict on ${trackedPath}; will reconcile next sync`,
						),
						"warn",
					);
				}
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				stats.errors.push({ path: trackedPath, message: msg });
				this.log(
					tr(`删除失败 ${trackedPath}: ${msg}`, `Delete failed for ${trackedPath}: ${msg}`),
					"error",
				);
			}
		}

		// 2b. Push local creations & updates.
		const pushEntries = localEntries.filter((entry) => !movedLocalTargets.has(entry.path));
		const pushTotal = pushEntries.length;
		let pushIndex = 0;
		let pushedSinceCheckpoint = 0;
		let checkpointChain = Promise.resolve();
		const completedSeqs = new Set<number>();

		const advanceLastSeq = (seq?: number) => {
			if (pullFailed || !seq || seq <= nextState.lastSeq) return;
			completedSeqs.add(seq);
			while (completedSeqs.has(nextState.lastSeq + 1)) {
				completedSeqs.delete(nextState.lastSeq + 1);
				nextState.lastSeq++;
			}
		};

		const maybeCheckpoint = async () => {
			if (this.isAborted()) return;
			pushedSinceCheckpoint++;
			if (pushedSinceCheckpoint >= 5) {
				pushedSinceCheckpoint = 0;
				const snapshot: SyncState = {
					lastSeq: nextState.lastSeq,
					syncedFiles: { ...nextState.syncedFiles },
				};
				checkpointChain = checkpointChain.then(() => this.checkpoint(snapshot));
				await checkpointChain;
			}
		};

		let mtimeBackfilled = false;
		const processPushEntry = async (
			entry: LocalFileEntry,
			waitBeforePut?: Promise<void>,
			markPutDispatched?: () => void,
		): Promise<void> => {
			const localPath = entry.path;
			try {
				if (this.isAborted()) {
					return;
				}
				const currentPushIndex = ++pushIndex;
				this.emitStatus("pushing", currentPushIndex, pushTotal, stats, localPath);

				if (maxFileSizeBytes > 0 && entry.size !== undefined && entry.size > maxFileSizeBytes) {
					stats.skippedTooLarge++;
					this.log(
						tr(
							`跳过超限本地文件 (${entry.size} B)：${localPath}`,
							`Skipped oversized local file (${entry.size} bytes): ${localPath}`,
						),
						"warn",
					);
					return;
				}

				const prev = nextState.syncedFiles[localPath];

				if (
					prev &&
					entry.mtime !== undefined &&
					entry.size !== undefined &&
					prev.localMtime !== undefined &&
					prev.localMtime === entry.mtime &&
					prev.size === entry.size
				) {
					return;
				}

				if (uploadsBlocked && !prev) {
					markQuotaBlocked(false);
					return;
				}

				const preReadStat = await this.getLocalStat(localPath);
				const bytes = precomputedBytes.get(localPath) ?? (await this.vault.readBinary(localPath));
				precomputedBytes.delete(localPath);
				if (maxFileSizeBytes > 0 && bytes.byteLength > maxFileSizeBytes) {
					stats.skippedTooLarge++;
					this.log(
						tr(
							`跳过超限本地文件 (${bytes.byteLength} B)：${localPath}`,
							`Skipped oversized local file (${bytes.byteLength} bytes): ${localPath}`,
						),
						"warn",
					);
					return;
				}

				const localHash = precomputedHashes.get(localPath) ?? (await sha256Hex(bytes));

				if (prev && localHash === prev.sha256) {
					if (entry.mtime !== undefined && prev.localMtime !== entry.mtime) {
						prev.localMtime = entry.mtime;
						mtimeBackfilled = true;
					}
					return;
				}

				// Preserve deterministic priority order for putFile dispatch while overlapping reads/hashes & concurrent uploads.
				if (waitBeforePut) {
					await waitBeforePut;
				}
				if (this.isAborted()) {
					return;
				}
				if (uploadsBlocked) {
					markQuotaBlocked(false);
					return;
				}

				const baseVersion = prev ? prev.version : 0;
				let putPromise: Promise<PutFileResult>;
				try {
					putPromise = this.uploadWithTracking(localPath, bytes, baseVersion, {
						sha256: localHash,
						onChunkProgress: (done, total) => {
							this.emitStatus("pushing", currentPushIndex, pushTotal, stats, localPath, done, total);
						},
					});
				} finally {
					markPutDispatched?.();
				}
				const putRes = await putPromise;

				if (putRes.status === "ok") {
					nextState.syncedFiles[localPath] = {
						sha256: putRes.file.sha256,
						version: putRes.file.version,
						size: putRes.file.size,
						...(entry.mtime !== undefined ? { localMtime: entry.mtime } : {}),
					};
					if (!putRes.unchanged) {
						stats.pushed++;
						this.recordChanged(stats, "push", localPath);
						this.log(
							tr(`↑ 上传：${localPath} (v${putRes.file.version})`, `↑ Uploaded: ${localPath} (v${putRes.file.version})`),
						);
					}
					advanceLastSeq(putRes.file.seq);
				} else {
					if (this.isAborted()) {
						return;
					}
					if (putRes.current && putRes.current.deleted === 0) {
						if (putRes.current.sha256.toLowerCase() === localHash.toLowerCase()) {
							nextState.syncedFiles[localPath] = {
								sha256: putRes.current.sha256,
								version: putRes.current.version,
								size: putRes.current.size,
								...(entry.mtime !== undefined ? { localMtime: entry.mtime } : {}),
							};
							advanceLastSeq(putRes.current.seq);
							await maybeCheckpoint();
							return;
						}
						const expectedSize = putRes.current.size;
						const remoteData = await this.downloadWithTracking(localPath, {
							expectedSize,
							expectedSha256: putRes.current.sha256,
							onChunkProgress: (done, total) => {
								this.emitStatus(
									"pushing",
									currentPushIndex,
									pushTotal,
									stats,
									localPath,
									done,
									total,
								);
							},
						});
						if (this.isAborted()) {
							return;
						}
						const nowStat = await this.getLocalStat(localPath);
						if (hasStatChanged(preReadStat, nowStat)) {
							this.log(
								tr(
									`上传冲突处理期间本地文件变更，将在下一轮重试：${localPath}`,
									`Local file modified during push conflict on ${localPath}; retrying next cycle`,
								),
								"warn",
							);
							return;
						}
						if (
							prev &&
							(await this.tryThreeWayMerge({
								path: localPath,
								localBytes: bytes,
								expectedStat: preReadStat,
								remoteBytes: remoteData,
								remoteVersion: putRes.current.version,
								baseVersion: prev.version,
								nextState,
								stats,
								pullFailed,
								uploadsBlocked,
								onQuotaBlocked: () => markQuotaBlocked(true),
								onSeqCommitted: advanceLastSeq,
							}))
						) {
							await maybeCheckpoint();
							return;
						}
						const confirmStat = await this.getLocalStat(localPath);
						if (hasStatChanged(preReadStat, confirmStat)) {
							this.log(
								tr(
									`上传冲突处理期间本地文件变更，将在下一轮重试：${localPath}`,
									`Local file modified during push conflict on ${localPath}; retrying next cycle`,
								),
								"warn",
							);
							return;
						}
						const conflictCopy = buildConflictPath(localPath, this.options.deviceId);
						await this.vault.writeBinary(conflictCopy, bytes);
						await this.vault.writeBinary(localPath, remoteData);
						const afterStat = await this.getLocalStat(localPath);
						nextState.syncedFiles[localPath] = {
							sha256: putRes.current.sha256,
							version: putRes.current.version,
							size: putRes.current.size,
							...(afterStat ? { localMtime: afterStat.mtime } : {}),
						};
						stats.conflicts++;
						this.recordChanged(stats, "conflict", conflictCopy);
						this.log(
							tr(`⚠ 上传冲突已保留副本：${conflictCopy}`, `⚠ Conflict copy saved: ${conflictCopy}`),
							"warn",
						);
					} else {
						const nowStat = await this.getLocalStat(localPath);
						if (hasStatChanged(preReadStat, nowStat)) {
							this.log(
								tr(
									`上传冲突处理期间本地文件变更，将在下一轮重试：${localPath}`,
									`Local file modified during push conflict on ${localPath}; retrying next cycle`,
								),
								"warn",
							);
							return;
						}
						const conflictCopy = buildConflictPath(localPath, this.options.deviceId);
						await this.vault.writeBinary(conflictCopy, bytes);
						await this.vault.remove(localPath);
						delete nextState.syncedFiles[localPath];
						stats.conflicts++;
						this.recordChanged(stats, "conflict", conflictCopy);
						this.log(
							tr(`⚠ 上传冲突已保留副本：${conflictCopy}`, `⚠ Conflict copy saved: ${conflictCopy}`),
							"warn",
						);
					}
				}

				await maybeCheckpoint();
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				if (err instanceof ConcurrentLocalEditError) {
					this.log(msg, "warn");
					return;
				}
				if (isQuotaExceededError(err)) {
					markQuotaBlocked(true);
					stats.errors.push({ path: localPath, message: msg });
					this.log(
						tr(`上传受额度限制中止 ${localPath}: ${msg}`, `Upload blocked by R2 quota for ${localPath}: ${msg}`),
						"error",
					);
					return;
				}
				stats.errors.push({ path: localPath, message: msg });
				this.log(
					tr(`上传失败 ${localPath}: ${msg}`, `Upload failed for ${localPath}: ${msg}`),
					"error",
				);
			} finally {
				markPutDispatched?.();
			}
		};

		const smallPushes: LocalFileEntry[] = [];
		const sequentialPushes: LocalFileEntry[] = [];
		const seenSmallPushLower = new Set<string>();
		for (const entry of pushEntries) {
			if (
				entry.size !== undefined &&
				entry.size <= SMALL_FILE_CONCURRENCY_BYTES &&
				!seenSmallPushLower.has(entry.path.toLowerCase())
			) {
				seenSmallPushLower.add(entry.path.toLowerCase());
				smallPushes.push(entry);
			} else {
				sequentialPushes.push(entry);
			}
		}

		const smallDispatchGates = smallPushes.map(() => {
			let resolve!: () => void;
			const promise = new Promise<void>((r) => {
				resolve = r;
			});
			return { promise, resolve };
		});

		await runWithConcurrency(smallPushes, SMALL_FILE_CONCURRENCY, (entry, idx) =>
			processPushEntry(
				entry,
				idx > 0 ? smallDispatchGates[idx - 1]?.promise : undefined,
				smallDispatchGates[idx]?.resolve,
			),
		);
		for (const entry of sequentialPushes) {
			if (this.isAborted()) break;
			await processPushEntry(entry);
		}
		await checkpointChain;

		const hasStateMutation =
			pullMutated ||
			mtimeBackfilled ||
			nextState.lastSeq !== state.lastSeq ||
			stats.pushed > 0 ||
			stats.moved > 0 ||
			stats.merged > 0 ||
			stats.deletedLocal > 0 ||
			stats.deletedRemote > 0 ||
			stats.pulled > 0 ||
			stats.conflicts > 0;
		if (hasStateMutation) {
			await this.checkpoint(nextState);
		}
		stats.latestSeq = nextState.lastSeq;
		if (!this.isAborted()) {
			this.emitStatus("done", pushTotal, pushTotal, stats);
		}
		return { nextState, stats };
	}
}
