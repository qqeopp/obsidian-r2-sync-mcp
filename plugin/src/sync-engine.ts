import { sha256Hex } from "./crypto";
import { basenameOf, hasControlCharacters, sanitizeDeviceId } from "./format";
import { tr } from "./i18n";
import { isMergeableTextFile, threeWayMerge } from "./merge";
import type {
	ChunkProgressCallback,
	DeleteFileResult,
	LocalFileEntry,
	MoveFileResult,
	PutFileResult,
	RemoteFileChange,
	RevisionInfo,
	SyncChangedFile,
	SyncedFileEntry,
	SyncLogLevel,
	SyncProgressEvent,
	SyncState,
	SyncStats,
	SyncTransferEvent,
	SyncTransport,
	SyncVaultIO,
	SyncVaultStat,
	TransportAbortOptions,
} from "./sync-types";

export type {
	ChunkProgressCallback,
	DeleteFileResult,
	LocalFileEntry,
	MoveFileResult,
	PutFileResult,
	RemoteFileChange,
	RevisionInfo,
	SyncChangedFile,
	SyncedFileEntry,
	SyncLogLevel,
	SyncProgressEvent,
	SyncState,
	SyncStats,
	SyncTransferEvent,
	SyncTransport,
	SyncVaultIO,
	SyncVaultStat,
	TransportAbortOptions,
};

const SMALL_FILE_CONCURRENCY_BYTES = 2 * 1024 * 1024;
const SMALL_FILE_CONCURRENCY = 4;
const PULL_CHECKPOINT_INTERVAL = 25;
const DELETE_CHECKPOINT_INTERVAL = 25;
const PUSH_CHECKPOINT_INTERVAL = 5;
const MAX_CONFLICT_DEVICE_LEN = 24;
const MAX_CONFLICT_FILENAME_BYTES = 240;

const utf8Encoder = new TextEncoder();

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

const PROTECTED_SHORT_ALIAS_REGEX = /^(?:obsidi~\d+|trash~\d+|_versi~\d+)$/i;
const WINDOWS_ILLEGAL_CHARS_REGEX = /[<>:"|?*]/;
const WINDOWS_RESERVED_NAME_REGEX = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;

const MASS_DELETE_MIN_TRACKED = 10;
const MASS_DELETE_RATIO_THRESHOLD = 0.5;

function isQuotaExceededError(err: unknown): boolean {
	if (!err || typeof err !== "object") return false;
	const rec = err as { status?: unknown; name?: unknown };
	return rec.status === 507 || rec.name === "QuotaExceededApiError";
}

function isAbortedRequestError(err: unknown): boolean {
	return err instanceof Error && err.name === "RequestAbortedError";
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

export function hasWindowsIllegalPathSegment(path: string): boolean {
	const normalized = normalizeVaultRelPath(path);
	const segments = normalized.split("/");
	for (const seg of segments) {
		if (!seg) continue;
		if (WINDOWS_ILLEGAL_CHARS_REGEX.test(seg) || WINDOWS_RESERVED_NAME_REGEX.test(seg)) {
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
	// Align with Obsidian's vault.getFiles() which excludes dot-prefixed hidden files & folders
	// (including .obsidian, .trash, .git, .DS_Store, .gitignore, etc.).
	const segments = normalized.split("/");
	if (segments.some((seg) => seg.startsWith("."))) {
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

function truncateUtf8ByBytes(text: string, maxBytes: number): string {
	if (maxBytes <= 0) return "";
	if (utf8Encoder.encode(text).byteLength <= maxBytes) return text;
	let out = "";
	let used = 0;
	for (const ch of Array.from(text)) {
		const len = utf8Encoder.encode(ch).byteLength;
		if (used + len > maxBytes) break;
		out += ch;
		used += len;
	}
	return out.replace(/[ .]+$/, "");
}

export function buildConflictPath(
	originalPath: string,
	deviceId: string,
	now = new Date(),
	suffixIndex = 0,
): string {
	const pad = (n: number) => String(n).padStart(2, "0");
	const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
	const safeDevice = (
		sanitizeDeviceId(deviceId, "device").replace(/[^A-Za-z0-9_-]/g, "") || "device"
	).slice(0, MAX_CONFLICT_DEVICE_LEN);
	const counter = suffixIndex > 1 ? `-${suffixIndex}` : "";
	const tag = ` (conflict ${safeDevice} ${stamp}${counter})`;

	const normalized = normalizeVaultRelPath(originalPath);
	const slashIdx = normalized.lastIndexOf("/");
	const dir = slashIdx >= 0 ? normalized.slice(0, slashIdx + 1) : "";
	const filename = slashIdx >= 0 ? normalized.slice(slashIdx + 1) : normalized;
	const dotIdx = filename.lastIndexOf(".");
	const rawStem = dotIdx > 0 ? filename.slice(0, dotIdx) : filename;
	const rawExt = dotIdx > 0 ? filename.slice(dotIdx) : "";

	const tagBytes = utf8Encoder.encode(tag).byteLength;
	const extBytes = utf8Encoder.encode(rawExt).byteLength;
	const safeExt = extBytes <= 32 ? rawExt : "";
	const safeExtBytes = safeExt ? extBytes : 0;
	const maxStemBytes = Math.max(1, MAX_CONFLICT_FILENAME_BYTES - tagBytes - safeExtBytes);
	const stem = truncateUtf8ByBytes(rawStem, maxStemBytes) || "file";

	return `${dir}${stem}${tag}${safeExt}`;
}

function isPriorityTextFile(path: string): boolean {
	const lower = path.toLowerCase();
	return lower.endsWith(".md") || lower.endsWith(".canvas") || lower.endsWith(".txt");
}

function hasStatChanged(
	before: SyncVaultStat | null | undefined,
	after: SyncVaultStat | null,
): boolean {
	if (before === undefined) return false;
	if (before === null) return after !== null;
	if (after === null) return true;
	return before.size !== after.size || before.mtime !== after.mtime;
}

interface SyncRunContext {
	state: SyncState;
	nextState: SyncState;
	stats: SyncStats;
	maxFileSizeBytes: number;
	ignoreOpts: { configDir?: string };
	isPullOnly: boolean;
	isCaseInsensitive: boolean;
	uploadsBlocked: boolean;
	quotaNoticeLogged: boolean;
	stateDirty: boolean;
	pullFailed: boolean;
	cursor: number;
	remoteChanges: Map<string, RemoteFileChange>;
	remoteDeletesByLower: Map<string, string>;
	caseCollisionPaths: Set<string>;
	deferredPaths: Set<string>;
	pulledThisRun: Set<string>;
	deletedLocalThisRun: Set<string>;
	checkpointChain: Promise<void>;
	markQuotaBlocked: (fromServer?: boolean) => void;
	enqueueCheckpoint: () => Promise<void>;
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

	private abortOpt(): TransportAbortOptions | undefined {
		return this.options.isAborted ? { isAborted: this.options.isAborted } : undefined;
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

	private trackTransfer<T>(
		direction: "upload" | "download",
		path: string,
		sizeBytes: number,
		innerProgress: ChunkProgressCallback | undefined,
		run: (wrappedProgress: ChunkProgressCallback | undefined) => Promise<T>,
	): Promise<T> {
		const onTransfer = this.options.onTransfer;
		if (!onTransfer) {
			return run(innerProgress);
		}
		onTransfer({ state: "start", direction, path, sizeBytes });
		const wrappedProgress: ChunkProgressCallback = (done, total) => {
			innerProgress?.(done, total);
			onTransfer({
				state: "progress",
				direction,
				path,
				sizeBytes,
				chunkCurrent: done,
				chunkTotal: total,
			});
		};
		try {
			return run(wrappedProgress).finally(() => {
				onTransfer({ state: "end", direction, path, sizeBytes });
			});
		} catch (err) {
			onTransfer({ state: "end", direction, path, sizeBytes });
			throw err;
		}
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
		const isAborted = this.options.isAborted;
		return this.trackTransfer("download", path, sizeBytes, options?.onChunkProgress, (onChunkProgress) =>
			this.transport.downloadFile(path, {
				...options,
				...(onChunkProgress ? { onChunkProgress } : {}),
				...(isAborted ? { isAborted } : {}),
			}),
		);
	}

	private uploadWithTracking(
		path: string,
		data: ArrayBuffer,
		baseVersion?: number,
		options?: { sha256?: string; onChunkProgress?: ChunkProgressCallback },
	): Promise<PutFileResult> {
		const sizeBytes = data.byteLength;
		const isAborted = this.options.isAborted;
		return this.trackTransfer("upload", path, sizeBytes, options?.onChunkProgress, (onChunkProgress) =>
			this.transport.putFile(path, data, baseVersion, {
				...options,
				...(onChunkProgress ? { onChunkProgress } : {}),
				...(isAborted ? { isAborted } : {}),
			}),
		);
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

	private async getLocalStat(path: string): Promise<SyncVaultStat | null> {
		if (!this.vault.stat) return null;
		return this.vault.stat(path);
	}

	private async writeAndStat(path: string, data: ArrayBuffer): Promise<SyncVaultStat | null> {
		const returned = await this.vault.writeBinary(path, data);
		if (returned !== undefined) {
			return returned;
		}
		return this.getLocalStat(path);
	}

	private async resolveUniqueConflictPath(originalPath: string): Promise<string> {
		const now = new Date();
		const first = buildConflictPath(originalPath, this.options.deviceId, now, 0);
		if (!(await this.vault.exists(first))) {
			return first;
		}
		for (let idx = 2; idx <= 999; idx++) {
			const candidate = buildConflictPath(originalPath, this.options.deviceId, now, idx);
			if (!(await this.vault.exists(candidate))) {
				return candidate;
			}
		}
		const fallback = `${Date.now().toString(36)}-${Math.floor(Math.random() * 10000)}`;
		return buildConflictPath(originalPath, `${this.options.deviceId}-${fallback}`, now, 0);
	}

	private async saveConflictCopyAndApplyRemote(input: {
		ctx: SyncRunContext;
		path: string;
		localBytes: ArrayBuffer;
		remoteBytes: ArrayBuffer;
		remoteMeta: { sha256: string; version: number; size: number };
		countPulled: boolean;
		oldCasingToRemove?: string;
		logMessage: (conflictCopy: string) => string;
	}): Promise<void> {
		const conflictCopy = await this.resolveUniqueConflictPath(input.path);
		await this.vault.writeBinary(conflictCopy, input.localBytes);
		if (input.oldCasingToRemove && input.oldCasingToRemove !== input.path) {
			await this.vault.remove(input.oldCasingToRemove).catch(() => {});
		}
		const afterStat = await this.writeAndStat(input.path, input.remoteBytes);
		input.ctx.nextState.syncedFiles[input.path] = {
			sha256: input.remoteMeta.sha256,
			version: input.remoteMeta.version,
			size: input.remoteMeta.size,
			...(afterStat ? { localMtime: afterStat.mtime } : {}),
		};
		input.ctx.stateDirty = true;
		input.ctx.pulledThisRun.add(input.path);
		input.ctx.stats.conflicts++;
		if (input.countPulled) {
			input.ctx.stats.pulled++;
		}
		this.recordChanged(input.ctx.stats, "conflict", conflictCopy);
		this.log(input.logMessage(conflictCopy), "warn");
	}

	private async tryThreeWayMerge(input: {
		ctx: SyncRunContext;
		path: string;
		localBytes: ArrayBuffer;
		expectedStat?: SyncVaultStat | null;
		remoteBytes: ArrayBuffer;
		remoteVersion: number;
		baseVersion: number;
		onSeqCommitted?: (seq: number) => void;
	}): Promise<boolean> {
		const { ctx } = input;
		if (
			ctx.uploadsBlocked ||
			ctx.isPullOnly ||
			!isMergeableTextFile(input.path) ||
			!this.transport.getRevisionText ||
			input.baseVersion < 1
		) {
			return false;
		}
		let baseText: string | null;
		try {
			baseText = await this.transport.getRevisionText(input.path, input.baseVersion, this.abortOpt());
		} catch (err) {
			if (this.isAborted() || isAbortedRequestError(err)) {
				throw err;
			}
			const msg = err instanceof Error ? err.message : String(err);
			this.log(
				tr(
					`获取历史基线版本失败 (${input.path} v${input.baseVersion})，降级为冲突副本：${msg}`,
					`Failed to fetch base revision (${input.path} v${input.baseVersion}); falling back to conflict copy: ${msg}`,
				),
				"warn",
			);
			return false;
		}
		if (baseText === null || this.isAborted()) return false;

		const prePutStat = await this.getLocalStat(input.path);
		if (hasStatChanged(input.expectedStat, prePutStat)) {
			throw new ConcurrentLocalEditError(input.path);
		}

		const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
		let localText: string;
		let remoteText: string;
		try {
			localText = decoder.decode(new Uint8Array(input.localBytes));
			remoteText = decoder.decode(new Uint8Array(input.remoteBytes));
		} catch {
			return false;
		}
		const hadBom = localText.startsWith("\uFEFF") || remoteText.startsWith("\uFEFF");
		const cleanBase = baseText.startsWith("\uFEFF") ? baseText.slice(1) : baseText;
		const cleanLocal = localText.startsWith("\uFEFF") ? localText.slice(1) : localText;
		const cleanRemote = remoteText.startsWith("\uFEFF") ? remoteText.slice(1) : remoteText;
		const mergeResult = threeWayMerge(cleanBase, cleanLocal, cleanRemote);
		if (mergeResult.hasConflict) return false;

		const finalMerged = hadBom ? `\uFEFF${mergeResult.merged}` : mergeResult.merged;
		const encoded = utf8Encoder.encode(finalMerged);
		const mergedBuf = encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength);
		const mergedSha = await sha256Hex(mergedBuf);
		let putRes: PutFileResult;
		try {
			putRes = await this.uploadWithTracking(input.path, mergedBuf, input.remoteVersion, {
				sha256: mergedSha,
			});
		} catch (err) {
			if (isQuotaExceededError(err)) {
				ctx.markQuotaBlocked(true);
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
				const conflictCopy = await this.resolveUniqueConflictPath(input.path);
				await this.vault.writeBinary(conflictCopy, latestLocal);
				ctx.stats.conflicts++;
				this.recordChanged(ctx.stats, "conflict", conflictCopy);
				this.log(
					tr(
						`⚠ 合并期间本地文件变更，已保留副本：${conflictCopy}`,
						`⚠ Local file changed during merge; conflict copy saved: ${conflictCopy}`,
					),
					"warn",
				);
			} else {
				this.log(
					tr(
						`⚠ 合并提交期间本地删除了 ${input.path}，云端已提交合并版本 (v${putRes.file.version})，已写回本地。`,
						`⚠ ${input.path} was deleted locally while merge committed remotely (v${putRes.file.version}); restoring merged version locally.`,
					),
					"warn",
				);
			}
		}

		const afterStat = await this.writeAndStat(input.path, mergedBuf);
		ctx.nextState.syncedFiles[input.path] = {
			sha256: putRes.file.sha256,
			version: putRes.file.version,
			size: putRes.file.size,
			...(afterStat ? { localMtime: afterStat.mtime } : {}),
		};
		ctx.stateDirty = true;
		ctx.pulledThisRun.add(input.path);
		if (input.onSeqCommitted) {
			input.onSeqCommitted(putRes.file.seq);
		} else if (!ctx.pullFailed && putRes.file.seq === ctx.nextState.lastSeq + 1) {
			ctx.nextState.lastSeq = putRes.file.seq;
		}
		ctx.stats.merged++;
		this.recordChanged(ctx.stats, "merge", input.path);
		this.log(
			tr(
				`⇄ 三方合并：${input.path} (v${putRes.file.version})`,
				`⇄ 3-way merged: ${input.path} (v${putRes.file.version})`,
			),
			"info",
		);
		return true;
	}

	private async fetchRemoteChanges(ctx: SyncRunContext): Promise<boolean> {
		let hasMore = true;
		while (hasMore) {
			if (this.isAborted()) {
				return false;
			}
			const page = await this.transport.getChanges(ctx.cursor, this.abortOpt());
			let pageMaxSeq = ctx.cursor;
			for (const rawChange of page.changes) {
				const normalizedPath = normalizeVaultRelPath(rawChange.path);
				const ch: RemoteFileChange =
					normalizedPath === rawChange.path ? rawChange : { ...rawChange, path: normalizedPath };
				const existing = ctx.remoteChanges.get(ch.path);
				if (!existing || ch.seq >= existing.seq) {
					ctx.remoteChanges.set(ch.path, ch);
				}
				if (ch.seq > pageMaxSeq) pageMaxSeq = ch.seq;
			}
			if (page.hasMore) {
				if (page.changes.length === 0 || pageMaxSeq <= ctx.cursor) {
					break;
				}
				ctx.cursor = pageMaxSeq;
			} else {
				ctx.cursor = Math.max(pageMaxSeq, page.latestSeq);
			}
			hasMore = page.hasMore;
		}
		return true;
	}

	private checkRemoteMassDeleteGuard(ctx: SyncRunContext): void {
		if (this.options.allowMassDelete) return;
		const initialTrackedCount = Object.keys(ctx.nextState.syncedFiles).length;
		if (initialTrackedCount < MASS_DELETE_MIN_TRACKED) return;

		// Build frequency map of added/updated remote sha256s so large remote folder renames
		// do not falsely trip the mass-delete guard.
		const addedShaCounts = new Map<string, number>();
		for (const ch of ctx.remoteChanges.values()) {
			if (
				ch.deleted === 0 &&
				ch.sha256 &&
				!shouldIgnorePath(ch.path, this.options.ignoredPaths, ctx.ignoreOpts)
			) {
				const key = ch.sha256.toLowerCase();
				addedShaCounts.set(key, (addedShaCounts.get(key) ?? 0) + 1);
			}
		}

		const netRemoteDeletes: RemoteFileChange[] = [];
		for (const ch of ctx.remoteChanges.values()) {
			if (
				ch.deleted !== 1 ||
				shouldIgnorePath(ch.path, this.options.ignoredPaths, ctx.ignoreOpts)
			) {
				continue;
			}
			const prev = ctx.nextState.syncedFiles[ch.path];
			if (!prev) continue;
			const prevSha = prev.sha256.toLowerCase();
			const matchCount = addedShaCounts.get(prevSha) ?? 0;
			if (matchCount > 0) {
				addedShaCounts.set(prevSha, matchCount - 1);
				continue;
			}
			netRemoteDeletes.push(ch);
		}

		if (shouldTripMassDeleteGuard(netRemoteDeletes.length, initialTrackedCount)) {
			throw new MassDeleteGuardError({
				direction: "remote",
				deleteCount: netRemoteDeletes.length,
				trackedCount: initialTrackedCount,
				samplePaths: netRemoteDeletes.slice(0, 5).map((c) => c.path),
			});
		}
	}

	private detectCaseCollisions(ctx: SyncRunContext): void {
		for (const ch of ctx.remoteChanges.values()) {
			if (ch.deleted === 1) {
				ctx.remoteDeletesByLower.set(ch.path.toLowerCase(), ch.path);
			}
		}
		if (!ctx.isCaseInsensitive) return;

		const activeByLower = new Map<string, string[]>();
		const addActive = (p: string) => {
			if (shouldIgnorePath(p, this.options.ignoredPaths, ctx.ignoreOpts)) return;
			const lower = p.toLowerCase();
			const list = activeByLower.get(lower);
			if (!list) {
				activeByLower.set(lower, [p]);
			} else if (!list.includes(p)) {
				list.push(p);
			}
		};

		for (const tracked of Object.keys(ctx.nextState.syncedFiles)) {
			const remote = ctx.remoteChanges.get(tracked);
			if (remote && remote.deleted === 1) continue;
			addActive(tracked);
		}
		for (const ch of ctx.remoteChanges.values()) {
			if (ch.deleted === 0) {
				addActive(ch.path);
			}
		}

		for (const paths of activeByLower.values()) {
			if (paths.length <= 1) continue;
			// Keep the first (already-tracked if present) path; protect colliding siblings from clobber/remote-delete.
			const sorted = [...paths].sort((a, b) => {
				const aTracked = ctx.nextState.syncedFiles[a] ? 0 : 1;
				const bTracked = ctx.nextState.syncedFiles[b] ? 0 : 1;
				if (aTracked !== bTracked) return aTracked - bTracked;
				return a.localeCompare(b);
			});
			const kept = sorted[0];
			for (const p of sorted) {
				ctx.deferredPaths.add(p);
			}
			for (const colliding of sorted.slice(1)) {
				ctx.caseCollisionPaths.add(colliding);
				const msg = tr(
					`检测到大小写路径冲突（当前文件系统不区分大小写）：${colliding} 与 ${kept} 冲突，已跳过以防数据覆盖`,
					`Case-insensitive path collision: ${colliding} conflicts with ${kept}; skipped to prevent overwrite`,
				);
				ctx.stats.errors.push({ path: colliding, message: msg });
				this.log(msg, "error");
			}
		}
	}

	private async runPullPhase(ctx: SyncRunContext): Promise<void> {
		const pullTotal = ctx.remoteChanges.size;
		let pullIndex = 0;
		let pullMutationsSinceCheckpoint = 0;

		const maybePullCheckpoint = async () => {
			pullMutationsSinceCheckpoint++;
			if (pullMutationsSinceCheckpoint >= PULL_CHECKPOINT_INTERVAL) {
				pullMutationsSinceCheckpoint = 0;
				await ctx.enqueueCheckpoint();
			}
		};

		const processPullChange = async (change: RemoteFileChange): Promise<void> => {
			if (this.isAborted()) {
				ctx.pullFailed = true;
				return;
			}
			const currentPullIndex = ++pullIndex;
			this.emitStatus("pulling", currentPullIndex, pullTotal, ctx.stats, change.path);

			if (shouldIgnorePath(change.path, this.options.ignoredPaths, ctx.ignoreOpts)) {
				return;
			}
			if (ctx.caseCollisionPaths.has(change.path)) {
				ctx.pullFailed = true;
				return;
			}

			try {
				const prev = ctx.nextState.syncedFiles[change.path];

				if (change.deleted === 1) {
					const localExists = await this.vault.exists(change.path);
					if (!localExists) {
						if (prev) {
							delete ctx.nextState.syncedFiles[change.path];
							ctx.stateDirty = true;
						}
						return;
					}
					if (!prev) {
						// Untracked local file; keep it without reading/hashing.
						this.log(
							tr(
								`保留本地已修改文件（云端已删除）：${change.path}`,
								`Kept locally modified file (deleted remotely): ${change.path}`,
							),
						);
						return;
					}
					const st = await this.getLocalStat(change.path);
					let unchanged = false;
					if (st && prev.localMtime !== undefined && prev.localMtime === st.mtime && prev.size === st.size) {
						unchanged = true;
					} else if (st && st.size !== prev.size) {
						unchanged = false;
					} else {
						const localBytes = await this.vault.readBinary(change.path);
						const localHash = await sha256Hex(localBytes);
						unchanged = localHash === prev.sha256;
					}

					if (unchanged) {
						const nowStat = await this.getLocalStat(change.path);
						if (hasStatChanged(st, nowStat)) {
							throw new ConcurrentLocalEditError(change.path);
						}
						await this.vault.remove(change.path);
						delete ctx.nextState.syncedFiles[change.path];
						ctx.stateDirty = true;
						ctx.deletedLocalThisRun.add(change.path);
						ctx.stats.deletedLocal++;
						this.recordChanged(ctx.stats, "delete_local", change.path);
						this.log(
							tr(
								`✕ 本地删除（云端已删）：${change.path}`,
								`✕ Deleted locally (removed remotely): ${change.path}`,
							),
						);
						await maybePullCheckpoint();
					} else {
						delete ctx.nextState.syncedFiles[change.path];
						ctx.stateDirty = true;
						this.log(
							tr(
								`保留本地已修改文件（云端已删除）：${change.path}`,
								`Kept locally modified file (deleted remotely): ${change.path}`,
							),
						);
					}
					return;
				}

				// Short-circuit oversized remote files BEFORE reading/hashing local disk.
				if (ctx.maxFileSizeBytes > 0 && change.size > ctx.maxFileSizeBytes) {
					ctx.stats.skippedTooLarge++;
					this.log(
						tr(
							`跳过超限远端文件 (${change.size} B)：${change.path}`,
							`Skipped oversized remote file (${change.size} B): ${change.path}`,
						),
						"warn",
					);
					return;
				}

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

				const onPullChunk = (done: number, total: number) => {
					this.emitStatus("pulling", currentPullIndex, pullTotal, ctx.stats, change.path, done, total);
				};

				const oldCaseDeletedPath = ctx.isCaseInsensitive
					? ctx.remoteDeletesByLower.get(change.path.toLowerCase())
					: undefined;
				const oldCasingToRemove =
					oldCaseDeletedPath && oldCaseDeletedPath !== change.path ? oldCaseDeletedPath : undefined;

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
						ctx.pullFailed = true;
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
						const raceHash = await sha256Hex(raceLocalBytes);
						if (raceHash === change.sha256) {
							ctx.nextState.syncedFiles[change.path] = {
								sha256: change.sha256,
								version: change.version,
								size: change.size,
								...(confirmStat ? { localMtime: confirmStat.mtime } : {}),
							};
							ctx.stateDirty = true;
							ctx.pulledThisRun.add(change.path);
							return;
						}
						await this.saveConflictCopyAndApplyRemote({
							ctx,
							path: change.path,
							localBytes: raceLocalBytes,
							remoteBytes: data,
							remoteMeta: change,
							countPulled: true,
							oldCasingToRemove,
							logMessage: (copy) =>
								tr(`⚠ 冲突已保留副本：${copy}`, `⚠ Conflict copy saved: ${copy}`),
						});
						await maybePullCheckpoint();
						return;
					}
					const afterStat = await this.writeAndStat(change.path, data);
					ctx.nextState.syncedFiles[change.path] = {
						sha256: change.sha256,
						version: change.version,
						size: change.size,
						...(afterStat ? { localMtime: afterStat.mtime } : {}),
					};
					ctx.stateDirty = true;
					ctx.pulledThisRun.add(change.path);
					ctx.stats.pulled++;
					this.recordChanged(ctx.stats, "pull", change.path);
					this.log(
						tr(
							`↓ 拉取新文件：${change.path} (v${change.version})`,
							`↓ Pulled new file: ${change.path} (v${change.version})`,
						),
					);
					await maybePullCheckpoint();
					return;
				}

				if (localHash === change.sha256) {
					// On case-insensitive FS, rewrite under canonical casing if old casing was deleted remotely.
					let mtime = st?.mtime ?? prev?.localMtime;
					if (oldCasingToRemove) {
						const bytesToRewrite = localBytes ?? (await this.vault.readBinary(change.path));
						await this.vault.remove(oldCasingToRemove).catch(() => {});
						const renamedStat = await this.writeAndStat(change.path, bytesToRewrite);
						mtime = renamedStat?.mtime ?? mtime;
					}
					ctx.nextState.syncedFiles[change.path] = {
						sha256: change.sha256,
						version: change.version,
						size: change.size,
						...(mtime !== undefined ? { localMtime: mtime } : {}),
					};
					ctx.stateDirty = true;
					ctx.pulledThisRun.add(change.path);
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
						ctx.pullFailed = true;
						return;
					}
					const nowStat = await this.getLocalStat(change.path);
					if (!hasStatChanged(preDownloadStat, nowStat)) {
						if (oldCasingToRemove) {
							await this.vault.remove(oldCasingToRemove).catch(() => {});
						}
						const afterStat = await this.writeAndStat(change.path, data);
						ctx.nextState.syncedFiles[change.path] = {
							sha256: change.sha256,
							version: change.version,
							size: change.size,
							...(afterStat ? { localMtime: afterStat.mtime } : {}),
						};
						ctx.stateDirty = true;
						ctx.pulledThisRun.add(change.path);
						ctx.stats.pulled++;
						this.recordChanged(ctx.stats, "pull", change.path);
						this.log(
							tr(
								`↓ 拉取更新：${change.path} (v${change.version})`,
								`↓ Pulled update: ${change.path} (v${change.version})`,
							),
						);
						await maybePullCheckpoint();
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
							ctx,
							path: change.path,
							localBytes: raceBytes,
							expectedStat: nowStat,
							remoteBytes: data,
							remoteVersion: change.version,
							baseVersion: prev.version,
						}))
					) {
						await maybePullCheckpoint();
						return;
					}
					const confirmStat = await this.getLocalStat(change.path);
					if (hasStatChanged(nowStat, confirmStat)) {
						throw new ConcurrentLocalEditError(change.path);
					}
					await this.saveConflictCopyAndApplyRemote({
						ctx,
						path: change.path,
						localBytes: raceBytes,
						remoteBytes: data,
						remoteMeta: change,
						countPulled: true,
						oldCasingToRemove,
						logMessage: (copy) =>
							tr(
								`⚠ 下载期间本地变更冲突，已保留副本：${copy}`,
								`⚠ Local edit conflict during download; conflict copy saved: ${copy}`,
							),
					});
					await maybePullCheckpoint();
					return;
				}

				const preDownloadStat = st ?? (await this.getLocalStat(change.path));
				// Avoid holding both a large non-mergeable local buffer and remote buffer in RAM simultaneously.
				const releaseLocalBeforeDownload =
					!isMergeableTextFile(change.path) &&
					(localBytes?.byteLength ?? st?.size ?? 0) > SMALL_FILE_CONCURRENCY_BYTES;
				if (releaseLocalBeforeDownload) {
					localBytes = null;
				} else if (localBytes === null) {
					localBytes = await this.vault.readBinary(change.path);
				}

				const remoteData = await this.downloadWithTracking(change.path, {
					expectedSize: change.size,
					expectedSha256: change.sha256,
					onChunkProgress: onPullChunk,
				});
				if (this.isAborted()) {
					ctx.pullFailed = true;
					return;
				}
				const nowStat = await this.getLocalStat(change.path);
				if (hasStatChanged(preDownloadStat, nowStat)) {
					throw new ConcurrentLocalEditError(change.path);
				}
				if (
					prev &&
					localBytes !== null &&
					!this.options.forcePullPaths?.has(normalizeVaultRelPath(change.path)) &&
					(await this.tryThreeWayMerge({
						ctx,
						path: change.path,
						localBytes,
						expectedStat: preDownloadStat,
						remoteBytes: remoteData,
						remoteVersion: change.version,
						baseVersion: prev.version,
					}))
				) {
					await maybePullCheckpoint();
					return;
				}
				if (localBytes === null) {
					localBytes = await this.vault.readBinary(change.path);
				}
				const confirmStat = await this.getLocalStat(change.path);
				if (hasStatChanged(preDownloadStat, confirmStat)) {
					throw new ConcurrentLocalEditError(change.path);
				}
				await this.saveConflictCopyAndApplyRemote({
					ctx,
					path: change.path,
					localBytes,
					remoteBytes: remoteData,
					remoteMeta: change,
					countPulled: true,
					oldCasingToRemove,
					logMessage: (copy) => tr(`⚠ 冲突已保留副本：${copy}`, `⚠ Conflict copy saved: ${copy}`),
				});
				await maybePullCheckpoint();
			} catch (err) {
				ctx.deferredPaths.add(change.path);
				const msg = err instanceof Error ? err.message : String(err);
				if (err instanceof ConcurrentLocalEditError) {
					ctx.pullFailed = true;
					this.log(msg, "warn");
					return;
				}
				if (isAbortedRequestError(err) || this.isAborted()) {
					ctx.pullFailed = true;
					return;
				}
				if (hasWindowsIllegalPathSegment(change.path)) {
					// OS-incompatible filename on Windows: report clearly without wedging lastSeq forever.
					const winMsg = tr(
						`当前系统不支持该路径字符，已跳过拉取 (${change.path})：${msg}`,
						`Filename contains characters unsupported on this OS; skipped (${change.path}): ${msg}`,
					);
					ctx.stats.errors.push({ path: change.path, message: winMsg });
					this.log(winMsg, "warn");
					return;
				}
				ctx.pullFailed = true;
				ctx.stats.errors.push({ path: change.path, message: msg });
				this.log(tr(`拉取失败 ${change.path}: ${msg}`, `Pull failed for ${change.path}: ${msg}`), "error");
			}
		};

		const remoteDeletes: RemoteFileChange[] = [];
		const smallPulls: RemoteFileChange[] = [];
		const sequentialPulls: RemoteFileChange[] = [];
		const seenSmallPullLower = new Set<string>();
		for (const change of ctx.remoteChanges.values()) {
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
		if (!ctx.pullFailed && !this.isAborted()) {
			if (ctx.nextState.lastSeq !== ctx.cursor) {
				ctx.nextState.lastSeq = ctx.cursor;
				ctx.stateDirty = true;
			}
		}
		await ctx.checkpointChain;
		const pullMutated = ctx.remoteChanges.size > 0 || ctx.nextState.lastSeq !== ctx.state.lastSeq;
		if (pullMutated) {
			await this.checkpoint(ctx.nextState);
		}
	}

	private resolvePendingRenameMap(): Map<string, string> {
		const raw = this.options.pendingRenames;
		const normalized = new Map<string, string>();
		if (!raw || raw.size === 0) return normalized;
		for (const [fromRaw, toRaw] of raw.entries()) {
			const from = normalizeVaultRelPath(fromRaw);
			const to = normalizeVaultRelPath(toRaw);
			if (from && to && from !== to) {
				normalized.set(from, to);
			}
		}
		// Collapse transitive chains A -> B -> C into A -> C with cycle detection.
		const collapsed = new Map<string, string>();
		for (const [start, initialNext] of normalized.entries()) {
			let cur = initialNext;
			const visited = new Set<string>([start]);
			while (normalized.has(cur) && !visited.has(cur)) {
				visited.add(cur);
				cur = normalized.get(cur)!;
			}
			if (cur !== start) {
				collapsed.set(start, cur);
			}
		}
		return collapsed;
	}

	private async detectAndApplyMoves(
		ctx: SyncRunContext,
		localEntries: LocalFileEntry[],
		localSet: Set<string>,
	): Promise<{
		movedLocalTargets: Set<string>;
		protectedMoveFromPaths: Set<string>;
		precomputedHashes: Map<string, { hash: string; size: number; mtime?: number }>;
	}> {
		const movedLocalTargets = new Set<string>();
		const protectedMoveFromPaths = new Set<string>();
		const precomputedHashes = new Map<string, { hash: string; size: number; mtime?: number }>();

		const deletedSet = new Set(
			Object.keys(ctx.nextState.syncedFiles).filter(
				(trackedPath) =>
					!ctx.deferredPaths.has(trackedPath) &&
					!localSet.has(trackedPath) &&
					!shouldIgnorePath(trackedPath, this.options.ignoredPaths, ctx.ignoreOpts),
			),
		);
		if (deletedSet.size === 0) {
			return { movedLocalTargets, protectedMoveFromPaths, precomputedHashes };
		}

		const entryByPath = new Map(localEntries.map((e) => [e.path, e]));
		const newEntries = localEntries.filter(
			(e) =>
				!ctx.nextState.syncedFiles[e.path] &&
				(ctx.maxFileSizeBytes === 0 || e.size === undefined || e.size <= ctx.maxFileSizeBytes),
		);
		if (newEntries.length === 0) {
			return { movedLocalTargets, protectedMoveFromPaths, precomputedHashes };
		}

		// O(N) size index for offline rename detection.
		const newEntriesBySize = new Map<number, LocalFileEntry[]>();
		for (const e of newEntries) {
			if (e.size === undefined || e.size <= 0) continue;
			const bucket = newEntriesBySize.get(e.size);
			if (bucket) {
				bucket.push(e);
			} else {
				newEntriesBySize.set(e.size, [e]);
			}
		}

		const matchedFromPaths = new Set<string>();
		const matchedNewPaths = new Set<string>();
		const moveCandidates: Array<{ fromPath: string; entry: LocalFileEntry }> = [];

		const verifyHashMatch = async (fromPath: string, entry: LocalFileEntry): Promise<boolean> => {
			const prev = ctx.nextState.syncedFiles[fromPath];
			if (!prev) return false;
			if (entry.size !== undefined && entry.size !== prev.size) return false;
			const cached = precomputedHashes.get(entry.path);
			if (cached && cached.size === prev.size) {
				return cached.hash === prev.sha256;
			}
			const statBefore = await this.getLocalStat(entry.path);
			const buf = await this.vault.readBinary(entry.path);
			if (ctx.maxFileSizeBytes > 0 && buf.byteLength > ctx.maxFileSizeBytes) return false;
			if (buf.byteLength !== prev.size) return false;
			const hash = await sha256Hex(buf);
			precomputedHashes.set(entry.path, {
				hash,
				size: buf.byteLength,
				mtime: statBefore?.mtime ?? entry.mtime,
			});
			return hash === prev.sha256;
		};

		const resolvedRenames = this.resolvePendingRenameMap();
		for (const [fromPath, toPath] of resolvedRenames.entries()) {
			if (!deletedSet.has(fromPath) || matchedFromPaths.has(fromPath)) continue;
			if (ctx.nextState.syncedFiles[toPath] || matchedNewPaths.has(toPath)) continue;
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

		for (const fromPath of deletedSet) {
			if (matchedFromPaths.has(fromPath)) continue;
			const prev = ctx.nextState.syncedFiles[fromPath];
			if (!prev || prev.size <= 0) continue;
			const bucket = newEntriesBySize.get(prev.size);
			if (!bucket) continue;
			const available = bucket.filter((e) => !matchedNewPaths.has(e.path));
			if (available.length === 0) continue;

			// Prefer exact match when unique, or basename-first when multiple files share size (up to small bucket cap).
			let candidatesToCheck: LocalFileEntry[] = [];
			if (available.length === 1) {
				candidatesToCheck = available;
			} else if (available.length <= 16) {
				const fromBase = basenameOf(fromPath).toLowerCase();
				candidatesToCheck = [...available].sort((a, b) => {
					const aSame = basenameOf(a.path).toLowerCase() === fromBase ? 0 : 1;
					const bSame = basenameOf(b.path).toLowerCase() === fromBase ? 0 : 1;
					return aSame - bSame;
				});
			}

			for (const candidate of candidatesToCheck) {
				try {
					if (await verifyHashMatch(fromPath, candidate)) {
						matchedFromPaths.add(fromPath);
						matchedNewPaths.add(candidate.path);
						moveCandidates.push({ fromPath, entry: candidate });
						break;
					}
				} catch {
					// Ignore read errors here; push/delete loops handle normal diagnostics
				}
			}
		}

		if (moveCandidates.length === 0) {
			return { movedLocalTargets, protectedMoveFromPaths, precomputedHashes };
		}

		// When uploads are quota-blocked, protect locally moved paths from Phase 2a remote deletion
		// so renamed files are never wiped from the cloud while new uploads are paused.
		if (ctx.uploadsBlocked || !this.transport.moveFile) {
			if (ctx.uploadsBlocked) {
				for (const { fromPath } of moveCandidates) {
					protectedMoveFromPaths.add(fromPath);
				}
				ctx.markQuotaBlocked(false);
				this.log(
					tr(
						`R2 额度受限：已保留 ${moveCandidates.length} 个本地重命名文件的云端原路径，待额度恢复后再同步。`,
						`R2 quota blocked: deferred ${moveCandidates.length} renamed file(s) without deleting their cloud sources.`,
					),
					"warn",
				);
			}
			return { movedLocalTargets, protectedMoveFromPaths, precomputedHashes };
		}

		let moveIdx = 0;
		for (let i = 0; i < moveCandidates.length; i++) {
			const candidate = moveCandidates[i];
			if (!candidate) continue;
			const { fromPath, entry } = candidate;
			if (this.isAborted()) {
				return { movedLocalTargets, protectedMoveFromPaths, precomputedHashes };
			}
			moveIdx++;
			this.emitStatus("pushing", moveIdx, moveCandidates.length, ctx.stats, entry.path);
			try {
				const prev = ctx.nextState.syncedFiles[fromPath];
				if (!prev) continue;
				const moveRes = await this.transport.moveFile(
					fromPath,
					entry.path,
					prev.version,
					this.abortOpt(),
				);
				if (moveRes.status === "ok") {
					delete ctx.nextState.syncedFiles[fromPath];
					movedLocalTargets.add(entry.path);
					const cached = precomputedHashes.get(entry.path);
					const effectiveMtime = cached?.mtime ?? entry.mtime;
					ctx.nextState.syncedFiles[entry.path] = {
						sha256: moveRes.to.sha256,
						version: moveRes.to.version,
						size: moveRes.to.size,
						...(effectiveMtime !== undefined ? { localMtime: effectiveMtime } : {}),
					};
					ctx.stateDirty = true;
					ctx.stats.moved++;
					this.recordChanged(ctx.stats, "move", entry.path);
					if (!ctx.pullFailed) {
						if (
							moveRes.from &&
							moveRes.from.seq === ctx.nextState.lastSeq + 1 &&
							moveRes.to.seq === ctx.nextState.lastSeq + 2
						) {
							ctx.nextState.lastSeq = moveRes.to.seq;
						} else if (moveRes.to.seq === ctx.nextState.lastSeq + 1) {
							ctx.nextState.lastSeq = moveRes.to.seq;
						}
					}
					this.log(
						tr(
							`➜ 服务端移动：${fromPath} → ${entry.path}`,
							`➜ Server move: ${fromPath} -> ${entry.path}`,
						),
					);
				} else {
					this.log(
						tr(
							`服务端移动冲突，降级为普通同步：${fromPath} → ${entry.path}`,
							`Server move conflict; falling back to standard sync: ${fromPath} -> ${entry.path}`,
						),
						"warn",
					);
				}
			} catch (err) {
				if (isAbortedRequestError(err) || this.isAborted()) {
					return { movedLocalTargets, protectedMoveFromPaths, precomputedHashes };
				}
				if (isQuotaExceededError(err)) {
					ctx.markQuotaBlocked(true);
					for (let j = i; j < moveCandidates.length; j++) {
						const rem = moveCandidates[j];
						if (rem) protectedMoveFromPaths.add(rem.fromPath);
					}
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
		if (ctx.stats.moved > 0) {
			await this.checkpoint(ctx.nextState);
		}
		return { movedLocalTargets, protectedMoveFromPaths, precomputedHashes };
	}

	private async runDeleteRemotePhase(
		ctx: SyncRunContext,
		localSet: Set<string>,
		protectedMoveFromPaths: Set<string>,
	): Promise<void> {
		const deletedCandidates = Object.keys(ctx.nextState.syncedFiles).filter(
			(trackedPath) =>
				!ctx.deferredPaths.has(trackedPath) &&
				!protectedMoveFromPaths.has(trackedPath) &&
				!localSet.has(trackedPath) &&
				!shouldIgnorePath(trackedPath, this.options.ignoredPaths, ctx.ignoreOpts),
		);
		const trackedBeforeLocalDeletes = Object.keys(ctx.nextState.syncedFiles).length;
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
		let deletedSinceCheckpoint = 0;

		for (const trackedPath of deletedCandidates) {
			if (this.isAborted()) {
				return;
			}
			deleteIndex++;
			this.emitStatus("deleting", deleteIndex, deleteTotal, ctx.stats, trackedPath);
			try {
				const prev = ctx.nextState.syncedFiles[trackedPath];
				if (!prev) continue;
				const delRes = await this.transport.deleteFile(trackedPath, prev.version, this.abortOpt());
				if (delRes.status === "ok") {
					delete ctx.nextState.syncedFiles[trackedPath];
					ctx.stateDirty = true;
					ctx.stats.deletedRemote++;
					this.recordChanged(ctx.stats, "delete_remote", trackedPath);
					if (!ctx.pullFailed && delRes.file && delRes.file.seq === ctx.nextState.lastSeq + 1) {
						ctx.nextState.lastSeq = delRes.file.seq;
					}
					this.log(
						tr(
							`✕ 云端删除（本地已删）：${trackedPath}`,
							`✕ Deleted remotely (removed locally): ${trackedPath}`,
						),
					);
					deletedSinceCheckpoint++;
					if (deletedSinceCheckpoint >= DELETE_CHECKPOINT_INTERVAL) {
						deletedSinceCheckpoint = 0;
						await ctx.enqueueCheckpoint();
					}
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
				if (isAbortedRequestError(err) || this.isAborted()) {
					return;
				}
				const msg = err instanceof Error ? err.message : String(err);
				ctx.stats.errors.push({ path: trackedPath, message: msg });
				this.log(
					tr(`删除失败 ${trackedPath}: ${msg}`, `Delete failed for ${trackedPath}: ${msg}`),
					"error",
				);
			}
		}
	}

	private async runPushLocalPhase(
		ctx: SyncRunContext,
		localEntries: LocalFileEntry[],
		movedLocalTargets: Set<string>,
		precomputedHashes: Map<string, { hash: string; size: number; mtime?: number }>,
	): Promise<void> {
		// Pre-filter unchanged mtime-cached entries to avoid progress event storms and gate allocations.
		const pushEntries = localEntries.filter((entry) => {
			if (movedLocalTargets.has(entry.path)) return false;
			const prev = ctx.nextState.syncedFiles[entry.path];
			if (
				prev &&
				entry.mtime !== undefined &&
				entry.size !== undefined &&
				prev.localMtime !== undefined &&
				prev.localMtime === entry.mtime &&
				prev.size === entry.size
			) {
				return false;
			}
			return true;
		});

		const pushTotal = pushEntries.length;
		let pushIndex = 0;
		let pushedSinceCheckpoint = 0;
		const completedSeqs = new Set<number>();

		const advanceLastSeq = (seq?: number) => {
			if (ctx.pullFailed || !seq || seq <= ctx.nextState.lastSeq) return;
			completedSeqs.add(seq);
			while (completedSeqs.has(ctx.nextState.lastSeq + 1)) {
				completedSeqs.delete(ctx.nextState.lastSeq + 1);
				ctx.nextState.lastSeq++;
				ctx.stateDirty = true;
			}
		};

		const maybePushCheckpoint = async () => {
			if (this.isAborted()) return;
			pushedSinceCheckpoint++;
			if (pushedSinceCheckpoint >= PUSH_CHECKPOINT_INTERVAL) {
				pushedSinceCheckpoint = 0;
				await ctx.enqueueCheckpoint();
			}
		};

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
				this.emitStatus("pushing", currentPushIndex, pushTotal, ctx.stats, localPath);

				if (ctx.maxFileSizeBytes > 0 && entry.size !== undefined && entry.size > ctx.maxFileSizeBytes) {
					ctx.stats.skippedTooLarge++;
					this.log(
						tr(
							`跳过超限本地文件 (${entry.size} B)：${localPath}`,
							`Skipped oversized local file (${entry.size} bytes): ${localPath}`,
						),
						"warn",
					);
					return;
				}

				const prev = ctx.nextState.syncedFiles[localPath];

				if (
					ctx.uploadsBlocked &&
					(!prev || (entry.size !== undefined && entry.size !== prev.size))
				) {
					ctx.markQuotaBlocked(false);
					return;
				}

				const preReadStat = await this.getLocalStat(localPath);
				const bytes = await this.vault.readBinary(localPath);
				if (ctx.maxFileSizeBytes > 0 && bytes.byteLength > ctx.maxFileSizeBytes) {
					ctx.stats.skippedTooLarge++;
					this.log(
						tr(
							`跳过超限本地文件 (${bytes.byteLength} B)：${localPath}`,
							`Skipped oversized local file (${bytes.byteLength} bytes): ${localPath}`,
						),
						"warn",
					);
					return;
				}

				const effectiveMtime = preReadStat?.mtime ?? entry.mtime;
				const cachedHash = precomputedHashes.get(localPath);
				const canReuseHash = Boolean(
					cachedHash &&
						cachedHash.size === bytes.byteLength &&
						cachedHash.mtime !== undefined &&
						effectiveMtime !== undefined &&
						cachedHash.mtime === effectiveMtime,
				);
				const localHash = canReuseHash && cachedHash ? cachedHash.hash : await sha256Hex(bytes);

				if (prev && localHash === prev.sha256) {
					if (effectiveMtime !== undefined && prev.localMtime !== effectiveMtime) {
						ctx.nextState.syncedFiles[localPath] = {
							...prev,
							localMtime: effectiveMtime,
						};
						ctx.stateDirty = true;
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
				if (ctx.uploadsBlocked) {
					ctx.markQuotaBlocked(false);
					return;
				}

				const baseVersion = prev ? prev.version : 0;
				let putPromise: Promise<PutFileResult>;
				try {
					putPromise = this.uploadWithTracking(localPath, bytes, baseVersion, {
						sha256: localHash,
						onChunkProgress: (done, total) => {
							this.emitStatus("pushing", currentPushIndex, pushTotal, ctx.stats, localPath, done, total);
						},
					});
				} finally {
					markPutDispatched?.();
				}
				const putRes = await putPromise;

				if (putRes.status === "ok") {
					ctx.nextState.syncedFiles[localPath] = {
						sha256: putRes.file.sha256,
						version: putRes.file.version,
						size: putRes.file.size,
						...(effectiveMtime !== undefined ? { localMtime: effectiveMtime } : {}),
					};
					ctx.stateDirty = true;
					if (!putRes.unchanged) {
						ctx.stats.pushed++;
						this.recordChanged(ctx.stats, "push", localPath);
						this.log(
							tr(
								`↑ 上传：${localPath} (v${putRes.file.version})`,
								`↑ Uploaded: ${localPath} (v${putRes.file.version})`,
							),
						);
					}
					advanceLastSeq(putRes.file.seq);
				} else {
					if (this.isAborted()) {
						return;
					}
					if (putRes.current && putRes.current.deleted === 0) {
						if (putRes.current.sha256.toLowerCase() === localHash.toLowerCase()) {
							ctx.nextState.syncedFiles[localPath] = {
								sha256: putRes.current.sha256,
								version: putRes.current.version,
								size: putRes.current.size,
								...(effectiveMtime !== undefined ? { localMtime: effectiveMtime } : {}),
							};
							ctx.stateDirty = true;
							advanceLastSeq(putRes.current.seq);
							await maybePushCheckpoint();
							return;
						}
						const expectedSize = putRes.current.size;
						if (ctx.maxFileSizeBytes > 0 && expectedSize > ctx.maxFileSizeBytes) {
							ctx.stats.skippedTooLarge++;
							this.log(
								tr(
									`上传冲突时远端文件超限 (${expectedSize} B)，已跳过拉取：${localPath}`,
									`Skipped oversized remote file (${expectedSize} B) during push conflict: ${localPath}`,
								),
								"warn",
							);
							return;
						}
						const remoteData = await this.downloadWithTracking(localPath, {
							expectedSize,
							expectedSha256: putRes.current.sha256,
							onChunkProgress: (done, total) => {
								this.emitStatus(
									"pushing",
									currentPushIndex,
									pushTotal,
									ctx.stats,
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
								ctx,
								path: localPath,
								localBytes: bytes,
								expectedStat: preReadStat,
								remoteBytes: remoteData,
								remoteVersion: putRes.current.version,
								baseVersion: prev.version,
								onSeqCommitted: advanceLastSeq,
							}))
						) {
							await maybePushCheckpoint();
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
						await this.saveConflictCopyAndApplyRemote({
							ctx,
							path: localPath,
							localBytes: bytes,
							remoteBytes: remoteData,
							remoteMeta: putRes.current,
							countPulled: false,
							logMessage: (copy) =>
								tr(`⚠ 上传冲突已保留副本：${copy}`, `⚠ Conflict copy saved: ${copy}`),
						});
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
						const conflictCopy = await this.resolveUniqueConflictPath(localPath);
						await this.vault.writeBinary(conflictCopy, bytes);
						await this.vault.remove(localPath);
						delete ctx.nextState.syncedFiles[localPath];
						ctx.stateDirty = true;
						ctx.stats.conflicts++;
						this.recordChanged(ctx.stats, "conflict", conflictCopy);
						this.log(
							tr(`⚠ 上传冲突已保留副本：${conflictCopy}`, `⚠ Conflict copy saved: ${conflictCopy}`),
							"warn",
						);
					}
				}

				await maybePushCheckpoint();
			} catch (err) {
				if (isAbortedRequestError(err) || this.isAborted()) {
					return;
				}
				const msg = err instanceof Error ? err.message : String(err);
				if (err instanceof ConcurrentLocalEditError) {
					this.log(msg, "warn");
					return;
				}
				if (isQuotaExceededError(err)) {
					ctx.markQuotaBlocked(true);
					ctx.stats.errors.push({ path: localPath, message: msg });
					this.log(
						tr(
							`上传受额度限制中止 ${localPath}: ${msg}`,
							`Upload blocked by R2 quota for ${localPath}: ${msg}`,
						),
						"error",
					);
					return;
				}
				ctx.stats.errors.push({ path: localPath, message: msg });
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
	}

	async runSync(state: SyncState): Promise<{ nextState: SyncState; stats: SyncStats }> {
		const isCaseInsensitive = Boolean(await this.vault.isCaseInsensitive?.());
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

		const ctx: SyncRunContext = {
			state,
			nextState,
			stats,
			maxFileSizeBytes: this.options.maxFileSizeBytes ?? 200 * 1024 * 1024,
			ignoreOpts: { configDir: this.options.configDir },
			isPullOnly: this.options.mode === "pull-only",
			isCaseInsensitive,
			uploadsBlocked: Boolean(this.options.blockUploads),
			quotaNoticeLogged: false,
			stateDirty: false,
			pullFailed: false,
			cursor: nextState.lastSeq,
			remoteChanges: new Map<string, RemoteFileChange>(),
			remoteDeletesByLower: new Map<string, string>(),
			caseCollisionPaths: new Set<string>(),
			deferredPaths: new Set<string>(),
			pulledThisRun: new Set<string>(),
			deletedLocalThisRun: new Set<string>(),
			checkpointChain: Promise.resolve(),
			markQuotaBlocked: (fromServer = false) => {
				ctx.uploadsBlocked = true;
				ctx.stats.quotaBlocked = true;
				if (!ctx.quotaNoticeLogged) {
					ctx.quotaNoticeLogged = true;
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
			},
			enqueueCheckpoint: async () => {
				if (this.isAborted()) return;
				const snapshot: SyncState = {
					lastSeq: ctx.nextState.lastSeq,
					syncedFiles: { ...ctx.nextState.syncedFiles },
				};
				ctx.checkpointChain = ctx.checkpointChain
					.catch(() => {})
					.then(async () => {
						try {
							await this.checkpoint(snapshot);
						} catch (err) {
							const msg = err instanceof Error ? err.message : String(err);
							this.log(
								tr(`同步进度保存失败：${msg}`, `Sync checkpoint save failed: ${msg}`),
								"warn",
							);
						}
					});
				await ctx.checkpointChain;
			},
		};

		this.emitStatus("connecting", 0, 0, stats);

		// 1. Pull phase: consume incremental changes from D1 cursor.
		const fetched = await this.fetchRemoteChanges(ctx);
		if (!fetched) {
			stats.latestSeq = nextState.lastSeq;
			return { nextState, stats };
		}
		this.checkRemoteMassDeleteGuard(ctx);
		this.detectCaseCollisions(ctx);
		await this.runPullPhase(ctx);

		if (this.isAborted() || ctx.isPullOnly) {
			stats.latestSeq = nextState.lastSeq;
			if (!this.isAborted()) {
				this.emitStatus("done", ctx.remoteChanges.size, ctx.remoteChanges.size, stats);
			}
			return { nextState, stats };
		}

		// 2. Push phase: scan local files vs syncedFiles baseline.
		const rawEntries: LocalFileEntry[] = this.vault.listEntries
			? await this.vault.listEntries()
			: (await this.vault.listFiles()).map((path) => ({ path }));

		// Filter out ignored, deferred, and stale entries for files removed in Phase 1 (vault index lag).
		const pulledLowerSet = new Set(Array.from(ctx.pulledThisRun, (p) => p.toLowerCase()));
		const localEntries: LocalFileEntry[] = [];
		for (const entry of rawEntries) {
			const normalizedPath = normalizeVaultRelPath(entry.path);
			if (
				ctx.deferredPaths.has(normalizedPath) ||
				shouldIgnorePath(normalizedPath, this.options.ignoredPaths, ctx.ignoreOpts)
			) {
				continue;
			}
			if (ctx.deletedLocalThisRun.has(normalizedPath)) {
				const replacedByNewCasing =
					ctx.isCaseInsensitive &&
					pulledLowerSet.has(normalizedPath.toLowerCase()) &&
					!ctx.pulledThisRun.has(normalizedPath);
				if (replacedByNewCasing || !(await this.vault.exists(normalizedPath))) {
					continue;
				}
			}
			localEntries.push(normalizedPath === entry.path ? entry : { ...entry, path: normalizedPath });
		}
		const localSet = new Set(localEntries.map((e) => e.path));
		const localLowerSet = new Set(localEntries.map((e) => e.path.toLowerCase()));

		// Protect against Obsidian vault.getFiles() index lag after Phase 1 writes:
		// confirm every missing tracked file truly does not exist on disk before treating it as deleted/moved.
		for (const trackedPath of Object.keys(nextState.syncedFiles)) {
			if (
				ctx.deferredPaths.has(trackedPath) ||
				localSet.has(trackedPath) ||
				shouldIgnorePath(trackedPath, this.options.ignoredPaths, ctx.ignoreOpts)
			) {
				continue;
			}
			if (ctx.pulledThisRun.has(trackedPath)) {
				localSet.add(trackedPath);
				continue;
			}
			if (ctx.isCaseInsensitive && localLowerSet.has(trackedPath.toLowerCase())) {
				// A differently-cased sibling is present in localEntries (local case-only rename);
				// skip vault.exists() so detectAndApplyMoves / Phase 2a can reconcile oldCasing -> newCasing.
				continue;
			}
			if (await this.vault.exists(trackedPath)) {
				localSet.add(trackedPath);
			}
		}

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

		// 2.0 Zero-bandwidth move/rename detection (pendingRenames + offline O(N) size/sha256 fallback).
		const { movedLocalTargets, protectedMoveFromPaths, precomputedHashes } =
			await this.detectAndApplyMoves(ctx, localEntries, localSet);
		if (this.isAborted()) {
			stats.latestSeq = nextState.lastSeq;
			return { nextState, stats };
		}

		// 2a. Push local deletions.
		await this.runDeleteRemotePhase(ctx, localSet, protectedMoveFromPaths);
		if (this.isAborted()) {
			stats.latestSeq = nextState.lastSeq;
			return { nextState, stats };
		}

		// 2b. Push local creations & updates.
		await this.runPushLocalPhase(ctx, localEntries, movedLocalTargets, precomputedHashes);
		await ctx.checkpointChain;

		if (ctx.stateDirty) {
			await this.checkpoint(nextState);
		}
		stats.latestSeq = nextState.lastSeq;
		if (!this.isAborted()) {
			this.emitStatus("done", localEntries.length, localEntries.length, stats);
		}
		return { nextState, stats };
	}
}
