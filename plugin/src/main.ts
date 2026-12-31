import { apiVersion, type Modal, Notice, Platform, Plugin, TAbstractFile, TFile } from "obsidian";
import { CloudSyncApiClient, type R2UsageInfo } from "./api-client";
import {
	basenameOf,
	formatDurationMs,
	formatPhaseLabel,
	formatQuotaBytes,
	formatSyncSummaryParts,
	truncateLabel,
	validateServerUrl,
} from "./format";
import { setLocale, tr } from "./i18n";
import { MassDeleteConfirmModal, SyncStatusModal } from "./modals";
import { RealtimeSyncClient, type RealtimeState, type RealtimeStateMeta } from "./realtime";
import { RevisionHistoryModal } from "./revisions-modal";
import {
	CloudSyncSettingTab,
	type CloudSyncSettings,
	DEFAULT_SETTINGS,
	generateDeviceId,
	sanitizeLoadedSettings,
} from "./settings";
import { StatusBarController } from "./status-bar";
import {
	MassDeleteGuardError,
	normalizeVaultRelPath,
	type RevisionInfo,
	shouldIgnorePath,
	SyncEngine,
	type SyncProgressEvent,
	type SyncState,
	type SyncStats,
} from "./sync-engine";
import { LargeTransferPillController } from "./transfer-pill";
import {
	checkForPluginUpdate,
	installPluginUpdate,
	parseGitHubRepoFromUrl,
	type PluginUpdateReleaseInfo,
} from "./updater";
import { createObsidianVaultIO, InternalWriteTracker } from "./vault-io";

export interface SyncLogEntry {
	time: number;
	level: "info" | "warn" | "error";
	message: string;
}

export interface SyncRunSnapshot {
	status: "idle" | "syncing" | "success" | "partial_error" | "error";
	phase?: SyncProgressEvent["phase"];
	current: number;
	total: number;
	currentPath?: string;
	chunkCurrent?: number;
	chunkTotal?: number;
	lastSyncAt: number | null;
	lastStats: SyncStats | null;
	lastChangeAt: number | null;
	lastChangeStats: SyncStats | null;
	lastError: string | null;
	logs: SyncLogEntry[];
}

export interface PersistedPluginData {
	settings: CloudSyncSettings;
	syncState: SyncState;
	lastSyncAt?: number | null;
	lastStats?: SyncStats | null;
	lastChangeAt?: number | null;
	lastChangeStats?: SyncStats | null;
	lastError?: string | null;
	lastQuota?: R2UsageInfo | null;
	logs?: SyncLogEntry[];
}

const DEFAULT_SYNC_STATE: SyncState = {
	lastSeq: 0,
	syncedFiles: {},
};

const MAX_LOG_ENTRIES = 100;
const FOCUS_SYNC_COOLDOWN_MS = 15_000;
const WAKE_EVENT_COALESCE_MS = 1_000;
const NOOP_LAST_SYNC_PERSIST_INTERVAL_MS = 15 * 60_000;
const REALTIME_DISCONNECT_LOG_DELAY_MS = 10_000;
const REALTIME_DISCONNECT_BURST_WINDOW_MS = 5 * 60_000;
const REALTIME_DISCONNECT_BURST_THRESHOLD = 3;
const BLOCKED_QUOTA_REFRESH_MS = 60_000;
const NON_RETRYING_REALTIME_CODES = new Set([401, 403, 1008, 4001, 4002, 4003, 4401, 4403]);

/**
 * Single-flight coalescing persistence queue: while a write is in flight, any number of
 * concurrent `save()` requests collapse into at most one follow-up write, and callers
 * requesting during an active write resolve only after the follow-up write commits.
 */
export class CoalescingSaver {
	private running = false;
	private dirty = false;
	private nextRun: Promise<void> | null = null;
	private resolveNext: (() => void) | null = null;
	private rejectNext: ((err: unknown) => void) | null = null;

	constructor(private readonly persist: () => Promise<void>) {}

	isRunning(): boolean {
		return this.running;
	}

	hasPending(): boolean {
		return this.running || this.dirty;
	}

	save(): Promise<void> {
		if (!this.running) {
			return this.startRun();
		}
		this.dirty = true;
		if (!this.nextRun) {
			this.nextRun = new Promise<void>((resolve, reject) => {
				this.resolveNext = resolve;
				this.rejectNext = reject;
			});
		}
		return this.nextRun;
	}

	private startRun(): Promise<void> {
		this.running = true;
		this.dirty = false;
		return (async () => {
			try {
				await this.persist();
			} finally {
				this.running = false;
				if (this.dirty) {
					const resolve = this.resolveNext;
					const reject = this.rejectNext;
					this.nextRun = null;
					this.resolveNext = null;
					this.rejectNext = null;
					this.startRun().then(
						() => resolve?.(),
						(err) => reject?.(err),
					);
				}
			}
		})();
	}
}

/**
 * Reconcile live `pendingRenames` against the snapshot consumed by a completed sync run.
 * If the user chained `B -> C` while `A -> B` was syncing (collapsing livePending to `A -> C`),
 * rewriting `A -> C` to `B -> C` preserves rename tracking for the follow-up sync.
 */
export function reconcilePendingRenames(
	livePending: Map<string, string>,
	usedSnapshot: ReadonlyMap<string, string>,
	syncedFiles: Readonly<Record<string, unknown>>,
): void {
	for (const [rawFrom, rawSnapTo] of usedSnapshot.entries()) {
		const fromPath = normalizeVaultRelPath(rawFrom);
		const snapToPath = normalizeVaultRelPath(rawSnapTo);
		const rawLiveTo = livePending.get(fromPath) ?? livePending.get(rawFrom);
		if (rawLiveTo === undefined) continue;
		const liveToPath = normalizeVaultRelPath(rawLiveTo);
		const completed = !syncedFiles[fromPath] || Boolean(syncedFiles[snapToPath]);
		if (!completed) continue;
		livePending.delete(fromPath);
		livePending.delete(rawFrom);
		if (liveToPath !== snapToPath) {
			livePending.set(snapToPath, liveToPath);
		}
	}
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function sanitizeSyncStats(raw: unknown): SyncStats | null {
	if (!isPlainRecord(raw)) return null;
	if (!Array.isArray(raw.errors)) return null;
	const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
	const errors: Array<{ path: string; message: string }> = [];
	for (const item of raw.errors) {
		if (!isPlainRecord(item)) continue;
		if (typeof item.path === "string" && typeof item.message === "string") {
			errors.push({ path: item.path, message: item.message });
		}
	}
	return {
		pulled: num(raw.pulled),
		pushed: num(raw.pushed),
		moved: num(raw.moved),
		merged: num(raw.merged),
		deletedLocal: num(raw.deletedLocal),
		deletedRemote: num(raw.deletedRemote),
		conflicts: num(raw.conflicts),
		skippedTooLarge: num(raw.skippedTooLarge),
		quotaBlocked: typeof raw.quotaBlocked === "boolean" ? raw.quotaBlocked : undefined,
		errors,
		latestSeq: num(raw.latestSeq),
	};
}

function sanitizeQuotaInfo(raw: unknown): R2UsageInfo | null {
	if (!isPlainRecord(raw)) return null;
	const usedBytes = raw.usedBytes;
	const freeQuotaBytes = raw.freeQuotaBytes;
	const usedPercent = raw.usedPercent;
	const objectCount = raw.objectCount;
	const checkedAt = raw.checkedAt;
	if (
		typeof usedBytes !== "number" ||
		!Number.isFinite(usedBytes) ||
		typeof freeQuotaBytes !== "number" ||
		!Number.isFinite(freeQuotaBytes) ||
		typeof usedPercent !== "number" ||
		!Number.isFinite(usedPercent) ||
		typeof objectCount !== "number" ||
		!Number.isFinite(objectCount) ||
		typeof checkedAt !== "number" ||
		!Number.isFinite(checkedAt)
	) {
		return null;
	}
	const numOrZero = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
	return {
		source: raw.source === "cloudflare-api" ? "cloudflare-api" : "d1-estimate",
		usedBytes,
		freeQuotaBytes,
		quotaGb: typeof raw.quotaGb === "number" && Number.isFinite(raw.quotaGb) ? raw.quotaGb : undefined,
		usedPercent,
		objectCount,
		publishedBytes: numOrZero(raw.publishedBytes),
		uploadedBytes: numOrZero(raw.uploadedBytes),
		filesBytes: numOrZero(raw.filesBytes),
		revisionsBytes: numOrZero(raw.revisionsBytes),
		quotaStopPercent:
			typeof raw.quotaStopPercent === "number" && Number.isFinite(raw.quotaStopPercent)
				? raw.quotaStopPercent
				: undefined,
		cached: typeof raw.cached === "boolean" ? raw.cached : false,
		checkedAt,
		apiError: typeof raw.apiError === "string" ? raw.apiError : undefined,
	};
}

export interface HydratedPluginState {
	settings: CloudSyncSettings;
	syncState: SyncState;
	lastSyncAt: number | null;
	lastStats: SyncStats | null;
	lastChangeAt: number | null;
	lastChangeStats: SyncStats | null;
	lastError: string | null;
	lastQuota: R2UsageInfo | null;
	logs: SyncLogEntry[];
	status: SyncRunSnapshot["status"];
}

/**
 * Defensively hydrate persisted `data.json` so corrupted or older-schema fields
 * cannot crash `onload()` or UI rendering.
 */
export function hydratePersistedData(
	raw: unknown,
	fallbackDeviceId: () => string = generateDeviceId,
): HydratedPluginState {
	const rec = isPlainRecord(raw) ? raw : {};
	const settings = sanitizeLoadedSettings(rec.settings, fallbackDeviceId);

	const rawSyncState = isPlainRecord(rec.syncState) ? rec.syncState : {};
	const rawSeq = rawSyncState.lastSeq;
	const lastSeq =
		typeof rawSeq === "number" && Number.isInteger(rawSeq) && rawSeq >= 0 ? rawSeq : 0;
	const syncedFiles: SyncState["syncedFiles"] = {};
	if (isPlainRecord(rawSyncState.syncedFiles)) {
		for (const [k, v] of Object.entries(rawSyncState.syncedFiles)) {
			if (isPlainRecord(v)) {
				syncedFiles[k] = v as unknown as SyncState["syncedFiles"][string];
			}
		}
	}

	const lastSyncAt =
		typeof rec.lastSyncAt === "number" && Number.isFinite(rec.lastSyncAt) ? rec.lastSyncAt : null;
	const lastStats = sanitizeSyncStats(rec.lastStats);
	const lastChangeAt =
		typeof rec.lastChangeAt === "number" && Number.isFinite(rec.lastChangeAt)
			? rec.lastChangeAt
			: null;
	const lastChangeStats = sanitizeSyncStats(rec.lastChangeStats);
	const lastError = typeof rec.lastError === "string" && rec.lastError ? rec.lastError : null;
	const lastQuota = sanitizeQuotaInfo(rec.lastQuota);

	const logs: SyncLogEntry[] = [];
	if (Array.isArray(rec.logs)) {
		for (const entry of rec.logs) {
			if (!isPlainRecord(entry)) continue;
			if (typeof entry.time !== "number" || !Number.isFinite(entry.time)) continue;
			if (typeof entry.message !== "string") continue;
			const msg = entry.message.trim();
			if (!msg) continue;
			const level: SyncLogEntry["level"] =
				entry.level === "error" || entry.level === "warn" ? entry.level : "info";
			logs.push({
				time: entry.time,
				level,
				message: msg.length > 500 ? `${msg.slice(0, 499)}…` : msg,
			});
		}
	}

	let status: SyncRunSnapshot["status"] = "idle";
	if (lastError) {
		status = "error";
	} else if (lastStats && lastStats.errors.length > 0) {
		status = "partial_error";
	} else if (lastSyncAt) {
		status = "success";
	}

	return {
		settings,
		syncState: { lastSeq, syncedFiles },
		lastSyncAt,
		lastStats,
		lastChangeAt,
		lastChangeStats,
		lastError,
		lastQuota,
		logs: logs.slice(-MAX_LOG_ENTRIES),
		status,
	};
}

export default class ObsidianCloudSyncPlugin extends Plugin {
	settings: CloudSyncSettings = { ...DEFAULT_SETTINGS };
	syncState: SyncState = { ...DEFAULT_SYNC_STATE, syncedFiles: {} };

	private pluginUnloaded = false;
	private layoutReady = false;
	private statusBar: StatusBarController | null = null;
	private transferPill: LargeTransferPillController | null = null;
	private ribbonEl: HTMLElement | null = null;
	private syncing = false;
	private activeSyncPromise: Promise<boolean> | null = null;
	private testingConnection = false;
	private checkingUpdate = false;
	private updatingPlugin = false;
	private latestUpdateInfo: PluginUpdateReleaseInfo | null = null;
	private lastUpdateError: string | null = null;
	private lastUpdateCheckedAt: number | null = null;
	private reloadTimer: number | null = null;
	private pendingFollowUp = false;
	private pendingFollowUpReason: "manual" | "edit" | "realtime" | "auto" | null = null;
	private pendingFollowUpQuiet = false;
	private pendingRealtimeSeq = 0;
	private pendingForcePullPaths = new Map<string, number>();
	private debounceTimer: number | null = null;
	private logSaveTimer: number | null = null;
	private intervalId: number | null = null;
	private statusListeners = new Set<() => void>();
	private activeModals = new Set<Modal>();
	private activeNotices = new Set<Notice>();
	private massDeleteModal: MassDeleteConfirmModal | null = null;
	private lastSyncFinishedAt = 0;
	private lastWakeEventAt = 0;
	private lastPersistedAt = 0;
	private writeTracker = new InternalWriteTracker();
	private pendingRenames = new Map<string, string>();
	private realtime: RealtimeSyncClient | null = null;
	private realtimeState: RealtimeState = "disconnected";
	private lastRealtimeConfigKey = "";
	private lastInsecureUrlWarned = "";
	private realtimeRefreshTimer: number | null = null;
	private realtimeDisconnectLogTimer: number | null = null;
	private realtimeDisconnectLogged = false;
	private realtimeConnectFailureLogged = false;
	private recentRealtimeDisconnects: number[] = [];
	private lastQuota: R2UsageInfo | null = null;
	private quotaInFlight: Promise<R2UsageInfo | null> | null = null;
	private quotaInFlightForced = false;
	private quotaPolicyTimer: number | null = null;
	private cachedIgnoredPathsText: string | null = null;
	private cachedIgnoredPaths: string[] = [];
	private allowUnloadSave = false;
	private readonly saver = new CoalescingSaver(async () => {
		if (this.pluginUnloaded && !this.allowUnloadSave) return;
		const payload: PersistedPluginData = {
			settings: this.settings,
			syncState: this.syncState,
			lastSyncAt: this.snapshot.lastSyncAt,
			lastStats: this.snapshot.lastStats,
			lastChangeAt: this.snapshot.lastChangeAt,
			lastChangeStats: this.snapshot.lastChangeStats,
			lastError: this.snapshot.lastError,
			lastQuota: this.lastQuota,
			logs: this.snapshot.logs,
		};
		await this.saveData(payload);
		this.lastPersistedAt = Date.now();
	});

	private snapshot: SyncRunSnapshot = {
		status: "idle",
		current: 0,
		total: 0,
		lastSyncAt: null,
		lastStats: null,
		lastChangeAt: null,
		lastChangeStats: null,
		lastError: null,
		logs: [],
	};

	async onload(): Promise<void> {
		this.pluginUnloaded = false;
		this.layoutReady = false;
		this.allowUnloadSave = false;
		await this.loadPluginData();
		if (this.pluginUnloaded) return;

		this.register(() => {
			this.clearPeriodicSyncTimer();
		});

		this.transferPill = new LargeTransferPillController({
			getThresholdMB: () => this.settings.largeTransferNoticeMB ?? 0,
			isUnloaded: () => this.pluginUnloaded,
			getTargetDocument: () =>
				Platform.isMobile
					? (this.app.workspace.containerEl?.doc ?? activeDocument)
					: activeDocument,
			onOpenStatus: () => {
				new SyncStatusModal(this.app, this).open();
			},
		});

		if (!Platform.isMobile) {
			const statusBarEl = this.addStatusBarItem();
			this.statusBar = new StatusBarController(
				statusBarEl,
				() => {
					if (this.snapshot.status === "error" || this.snapshot.status === "partial_error") {
						new SyncStatusModal(this.app, this).open();
					} else {
						void this.triggerSync(true);
					}
				},
				() => {
					if (!this.pluginUnloaded) {
						this.refreshStatusBar();
					}
				},
			);
			this.refreshStatusBar();
		}

		this.ribbonEl = this.addRibbonIcon("refresh-cw", tr("立即同步云端库", "Sync vault with cloud"), () => {
			void this.triggerSync(true);
		});

		this.addCommand({
			id: "sync-now",
			name: tr("立即同步云端库", "Sync vault with cloud"),
			callback: () => {
				void this.triggerSync(true);
			},
		});

		this.addCommand({
			id: "show-sync-status",
			name: tr("查看同步状态与日志", "Open sync status and logs"),
			callback: () => {
				new SyncStatusModal(this.app, this).open();
			},
		});

		this.addCommand({
			id: "toggle-auto-sync",
			name: tr("暂停 / 恢复自动同步", "Pause or resume auto-sync"),
			callback: async () => {
				const nextPaused = !this.settings.autoSyncPaused;
				await this.setAutoSyncPaused(nextPaused);
				new Notice(
					nextPaused
						? tr("已暂停自动同步（仍可手动同步）", "Auto-sync paused (manual sync still works)")
						: tr("已恢复自动同步", "Auto-sync resumed"),
					4000,
				);
			},
		});

		this.addCommand({
			id: "view-file-revisions",
			name: tr("查看当前笔记的云端历史版本", "View cloud revision history for active file"),
			callback: () => {
				if (!this.isConfigured()) {
					new Notice(
						tr("请先配置服务器地址与同步密钥。", "Configure server URL and sync token first."),
						4000,
					);
					return;
				}
				const file = this.app.workspace.getActiveFile();
				if (!file) {
					new Notice(tr("请先打开一个文件再查看历史版本。", "Open a file first to view revisions."), 4000);
					return;
				}
				new RevisionHistoryModal(this.app, this, file.path).open();
			},
		});

		this.addCommand({
			id: "check-for-updates",
			name: tr("检查插件更新", "Check for plugin updates"),
			callback: () => {
				void this.checkForUpdates(true);
			},
		});

		const ignoreOpts = () => ({
			configDir: this.app.vault.configDir,
		});

		this.registerEvent(
			this.app.workspace.on("file-menu", (menu, file) => {
				if (!(file instanceof TFile) || !this.isConfigured()) return;
				if (shouldIgnorePath(file.path, this.getIgnoredPaths(), ignoreOpts())) return;
				menu.addItem((item) => {
					item.setTitle(tr("查看云端历史版本", "View cloud revision history"))
						.setIcon("history")
						.onClick(() => {
							new RevisionHistoryModal(this.app, this, file.path).open();
						});
				});
			}),
		);

		this.addSettingTab(new CloudSyncSettingTab(this.app, this));

		const scheduleOnEvent = (file: TAbstractFile, eventType: "write" | "delete" = "write") => {
			if (this.pluginUnloaded || this.settings.autoSyncPaused) return;
			if (!(file instanceof TFile)) return;
			if (shouldIgnorePath(file.path, this.getIgnoredPaths(), ignoreOpts())) return;
			if (this.writeTracker.isInternalFile(file, eventType)) return;
			this.scheduleDebouncedSync();
		};

		// Coalesce focus/visibility/online wake storms and gate behind layoutReady.
		const handleWakeEvent = (source: "focus" | "visibility" | "online") => {
			if (
				!this.layoutReady ||
				this.pluginUnloaded ||
				this.settings.autoSyncPaused ||
				!this.isConfigured()
			) {
				return;
			}
			const now = Date.now();
			const withinBurst = now - this.lastWakeEventAt < WAKE_EVENT_COALESCE_MS;
			if (withinBurst && source !== "online") {
				return;
			}
			this.lastWakeEventAt = now;
			this.realtime?.reconnectNow(source === "online");
			if (this.syncing) return;
			if (now - this.lastSyncFinishedAt < FOCUS_SYNC_COOLDOWN_MS) return;
			void this.triggerSync(false, "auto");
		};

		this.registerDomEvent(window, "focus", () => handleWakeEvent("focus"));
		this.registerDomEvent(window, "online", () => handleWakeEvent("online"));
		const mainDoc = this.app.workspace.containerEl?.doc ?? activeDocument;
		this.registerDomEvent(mainDoc, "visibilitychange", () => {
			if (mainDoc.visibilityState === "visible") {
				handleWakeEvent("visibility");
			}
		});

		this.app.workspace.onLayoutReady(() => {
			if (this.pluginUnloaded) return;
			this.layoutReady = true;
			// Register vault file listeners after layout is ready so startup indexing does not emit create events for every existing file.
			this.registerEvent(this.app.vault.on("create", (f) => scheduleOnEvent(f, "write")));
			this.registerEvent(this.app.vault.on("modify", (f) => scheduleOnEvent(f, "write")));
			this.registerEvent(this.app.vault.on("delete", (f) => scheduleOnEvent(f, "delete")));
			this.registerEvent(
				this.app.vault.on("rename", (file, oldPath) => {
					if (this.pluginUnloaded) return;
					const ignored = this.getIgnoredPaths();
					const oldIgnored = shouldIgnorePath(oldPath, ignored, ignoreOpts());
					const newIgnored = shouldIgnorePath(file.path, ignored, ignoreOpts());
					const isInternal =
						(file instanceof TFile && this.writeTracker.isInternalFile(file, "write")) ||
						this.writeTracker.isInternalPath(oldPath);
					if (file instanceof TFile && !isInternal && !oldIgnored && !newIgnored) {
						this.recordPendingRename(oldPath, file.path);
					}
					if (!this.settings.autoSyncPaused && !isInternal && (!oldIgnored || !newIgnored)) {
						this.scheduleDebouncedSync();
					}
				}),
			);
			this.restartPeriodicSync();
			this.refreshRealtimeConnection();
			if (this.settings.syncOnStartup && !this.settings.autoSyncPaused && this.isConfigured()) {
				void this.triggerSync(false, "auto");
			} else if (!this.settings.syncOnStartup) {
				// Prevent immediate post-startup window focus from contradicting syncOnStartup=false.
				this.lastSyncFinishedAt = Date.now();
			}
		});
	}

	onunload(): void {
		const hadPendingLogSave = this.logSaveTimer !== null;
		if (this.logSaveTimer !== null) {
			window.clearTimeout(this.logSaveTimer);
			this.logSaveTimer = null;
		}
		if (hadPendingLogSave || this.saver.hasPending()) {
			this.allowUnloadSave = true;
			void this.saver.save().catch(() => {});
		}

		this.pluginUnloaded = true;
		this.layoutReady = false;
		if (this.debounceTimer !== null) {
			window.clearTimeout(this.debounceTimer);
			this.debounceTimer = null;
		}
		if (this.reloadTimer !== null) {
			window.clearTimeout(this.reloadTimer);
			this.reloadTimer = null;
		}
		this.clearPeriodicSyncTimer();
		if (this.quotaPolicyTimer !== null) {
			window.clearTimeout(this.quotaPolicyTimer);
			this.quotaPolicyTimer = null;
		}
		if (this.realtimeRefreshTimer !== null) {
			window.clearTimeout(this.realtimeRefreshTimer);
			this.realtimeRefreshTimer = null;
		}
		if (this.realtimeDisconnectLogTimer !== null) {
			window.clearTimeout(this.realtimeDisconnectLogTimer);
			this.realtimeDisconnectLogTimer = null;
		}
		this.statusBar?.destroy();
		this.statusBar = null;
		this.transferPill?.destroy();
		this.transferPill = null;

		for (const notice of [...this.activeNotices]) {
			notice.hide();
		}
		this.activeNotices.clear();
		for (const modal of [...this.activeModals]) {
			modal.close();
		}
		this.activeModals.clear();
		this.massDeleteModal = null;

		this.pendingFollowUp = false;
		this.pendingFollowUpReason = null;
		this.pendingFollowUpQuiet = false;
		this.pendingRealtimeSeq = 0;
		this.pendingForcePullPaths.clear();
		this.realtime?.disconnect();
		this.realtime = null;
		this.statusListeners.clear();
		this.pendingRenames.clear();
	}

	trackModal(modal: Modal): () => void {
		this.activeModals.add(modal);
		return () => {
			this.activeModals.delete(modal);
		};
	}

	private createPersistentNotice(message: string): Notice {
		const notice = new Notice(message, 0);
		this.activeNotices.add(notice);
		return notice;
	}

	private dismissPersistentNotice(notice: Notice | null): void {
		if (!notice) return;
		this.activeNotices.delete(notice);
		notice.hide();
	}

	isUnloaded(): boolean {
		return this.pluginUnloaded;
	}

	isSyncing(): boolean {
		return this.syncing;
	}

	isTestingConnection(): boolean {
		return this.testingConnection;
	}

	getUpdateState(): {
		currentVersion: string;
		repo: string;
		checking: boolean;
		updating: boolean;
		release: PluginUpdateReleaseInfo | null;
		error: string | null;
		checkedAt: number | null;
	} {
		return {
			currentVersion: this.manifest.version,
			repo: parseGitHubRepoFromUrl(this.manifest.authorUrl),
			checking: this.checkingUpdate,
			updating: this.updatingPlugin,
			release: this.latestUpdateInfo,
			error: this.lastUpdateError,
			checkedAt: this.lastUpdateCheckedAt,
		};
	}

	private async fetchLatestUpdateRelease(): Promise<PluginUpdateReleaseInfo | null> {
		const repo = parseGitHubRepoFromUrl(this.manifest.authorUrl);
		try {
			const info = await checkForPluginUpdate(this.manifest.version, { repo });
			if (this.pluginUnloaded) return null;
			this.latestUpdateInfo = info;
			this.lastUpdateError = null;
			this.lastUpdateCheckedAt = Date.now();
			this.appendLog(
				"info",
				info.hasUpdate
					? tr(
							`检查更新：发现新版本 v${info.latestVersion}（当前 v${info.currentVersion}）`,
							`Update check: new version v${info.latestVersion} available (current v${info.currentVersion})`,
						)
					: tr(
							`检查更新：当前 v${info.currentVersion} 已是最新版本`,
							`Update check: v${info.currentVersion} is up to date`,
						),
			);
			return info;
		} catch (err) {
			if (this.pluginUnloaded) return null;
			const msg = err instanceof Error ? err.message : String(err);
			this.lastUpdateError = msg;
			this.lastUpdateCheckedAt = Date.now();
			this.appendLog("warn", tr(`检查插件更新失败：${msg}`, `Plugin update check failed: ${msg}`));
			return null;
		}
	}

	async checkForUpdates(notify = true): Promise<PluginUpdateReleaseInfo | null> {
		if (this.pluginUnloaded || this.checkingUpdate || this.updatingPlugin) {
			return this.latestUpdateInfo;
		}
		this.checkingUpdate = true;
		this.lastUpdateError = null;
		this.notifyStatusListeners();

		try {
			const info = await this.fetchLatestUpdateRelease();
			if (this.pluginUnloaded) return null;
			if (info && notify) {
				new Notice(
					info.hasUpdate
						? tr(
								`发现新版本 v${info.latestVersion}（当前 v${info.currentVersion}），可在插件设置中一键更新。`,
								`New version v${info.latestVersion} available (current v${info.currentVersion}). Open plugin settings to update.`,
							)
						: tr(
								`已是最新版本（v${info.currentVersion}）。`,
								`Already up to date (v${info.currentVersion}).`,
							),
					5000,
				);
			} else if (!info && notify && this.lastUpdateError) {
				new Notice(this.lastUpdateError, 7000);
			}
			return info;
		} finally {
			this.checkingUpdate = false;
			if (!this.pluginUnloaded) {
				this.notifyStatusListeners();
			}
		}
	}

	async installLatestUpdate(): Promise<boolean> {
		if (this.pluginUnloaded || this.updatingPlugin || this.checkingUpdate) return false;
		if (this.syncing) {
			new Notice(
				tr("请等待当前同步完成后再更新插件。", "Please wait for the current sync to finish before updating."),
				4000,
			);
			return false;
		}

		// Lock before any await so concurrent update clicks or background syncs cannot race in.
		this.updatingPlugin = true;
		this.lastUpdateError = null;
		this.notifyStatusListeners();

		let reloadPending = false;
		let progressNotice: Notice | null = null;
		try {
			let release = this.latestUpdateInfo;
			if (!release) {
				release = await this.fetchLatestUpdateRelease();
			}
			if (!release || this.pluginUnloaded) {
				if (this.lastUpdateError && !this.pluginUnloaded) {
					new Notice(this.lastUpdateError, 7000);
				}
				return false;
			}
			if (!release.hasUpdate) {
				new Notice(
					tr(
						`当前版本 v${release.currentVersion} 已是最新，无需更新。`,
						`Version v${release.currentVersion} is already up to date.`,
					),
					4000,
				);
				return false;
			}

			progressNotice = this.createPersistentNotice(
				tr(
					`正在从 GitHub 下载 v${release.latestVersion}...`,
					`Downloading v${release.latestVersion} from GitHub...`,
				),
			);

			const pluginDir =
				this.manifest.dir || `${this.app.vault.configDir}/plugins/${this.manifest.id}`;
			const result = await installPluginUpdate(release, {
				pluginId: this.manifest.id,
				pluginDir,
				appVersion: apiVersion,
				adapter: this.app.vault.adapter,
			});
			this.dismissPersistentNotice(progressNotice);
			progressNotice = null;
			if (this.pluginUnloaded) return false;

			this.appendLog(
				"info",
				tr(
					`插件已下载并安装 v${result.installedVersion}，准备重载...`,
					`Installed plugin update v${result.installedVersion}; reloading...`,
				),
			);
			await this.savePluginData();
			if (this.pluginUnloaded) return false;

			const appWithPlugins = this.app as unknown as {
				plugins?: {
					loadManifests?: () => Promise<void>;
					disablePlugin?: (id: string) => Promise<void>;
					enablePlugin?: (id: string) => Promise<void>;
				};
			};
			const pluginsMgr = appWithPlugins.plugins;
			const pluginId = this.manifest.id;

			if (pluginsMgr?.disablePlugin && pluginsMgr?.enablePlugin) {
				reloadPending = true;
				new Notice(
					tr(
						`已更新至 v${result.installedVersion}，正在重载插件...`,
						`Updated to v${result.installedVersion}, reloading plugin...`,
					),
					4000,
				);
				this.reloadTimer = window.setTimeout(() => {
					this.reloadTimer = null;
					if (this.pluginUnloaded) return;
					void (async () => {
						try {
							await pluginsMgr.loadManifests?.();
							await pluginsMgr.disablePlugin?.(pluginId);
							await pluginsMgr.enablePlugin?.(pluginId);
							new Notice(
								tr(
									`Cloudflare R2 Sync 已更新并重载至 v${result.installedVersion}。`,
									`Cloudflare R2 Sync updated and reloaded to v${result.installedVersion}.`,
								),
								5000,
							);
						} catch {
							this.updatingPlugin = false;
							if (!this.pluginUnloaded) {
								this.notifyStatusListeners();
							}
							new Notice(
								tr(
									`已下载 v${result.installedVersion}，自动重载失败，请重新启用插件或重启 Obsidian 生效。`,
									`Downloaded v${result.installedVersion}; auto-reload failed, please re-enable the plugin or restart Obsidian.`,
								),
								8000,
							);
						}
					})();
				}, 150);
			} else {
				new Notice(
					tr(
						`已下载 v${result.installedVersion}，请重启 Obsidian 应用更新。`,
						`Downloaded v${result.installedVersion}. Restart Obsidian to apply the update.`,
					),
					8000,
				);
			}
			return true;
		} catch (err) {
			this.dismissPersistentNotice(progressNotice);
			if (this.pluginUnloaded) return false;
			const msg = err instanceof Error ? err.message : String(err);
			this.lastUpdateError = msg;
			this.appendLog("error", tr(`更新插件失败：${msg}`, `Plugin update failed: ${msg}`));
			new Notice(tr(`更新失败：${msg}`, `Update failed: ${msg}`), 9000);
			return false;
		} finally {
			if (!reloadPending) {
				this.updatingPlugin = false;
				if (!this.pluginUnloaded) {
					this.notifyStatusListeners();
				}
			}
		}
	}

	getStatusSnapshot(): SyncRunSnapshot {
		return {
			...this.snapshot,
			logs: [...this.snapshot.logs],
		};
	}

	subscribeStatus(listener: () => void): () => void {
		this.statusListeners.add(listener);
		return () => {
			this.statusListeners.delete(listener);
		};
	}

	private notifyStatusListeners(): void {
		if (this.pluginUnloaded) return;
		this.refreshStatusBar();
		for (const listener of this.statusListeners) {
			try {
				listener();
			} catch (err) {
				console.error("Status listener error:", err);
			}
		}
	}

	private scheduleLogSave(): void {
		if (this.pluginUnloaded || this.syncing) return;
		if (this.logSaveTimer !== null) {
			window.clearTimeout(this.logSaveTimer);
		}
		this.logSaveTimer = window.setTimeout(() => {
			this.logSaveTimer = null;
			if (!this.pluginUnloaded && !this.syncing) {
				void this.savePluginData();
			}
		}, 1200);
	}

	private appendLog(level: SyncLogEntry["level"], message: string): void {
		const next = [...this.snapshot.logs, { time: Date.now(), level, message }];
		if (next.length > MAX_LOG_ENTRIES) {
			next.splice(0, next.length - MAX_LOG_ENTRIES);
		}
		this.snapshot.logs = next;
		this.scheduleLogSave();
	}

	clearLogs(): void {
		if (this.pluginUnloaded) return;
		this.snapshot.logs = [];
		void this.savePluginData();
		this.notifyStatusListeners();
	}

	async setAutoSyncPaused(paused: boolean): Promise<void> {
		if (this.pluginUnloaded || this.settings.autoSyncPaused === paused) return;
		this.settings.autoSyncPaused = paused;
		if (paused) {
			if (this.debounceTimer !== null) {
				window.clearTimeout(this.debounceTimer);
				this.debounceTimer = null;
			}
			if (this.pendingFollowUpReason !== "manual") {
				this.pendingFollowUp = false;
				this.pendingFollowUpReason = null;
				this.pendingFollowUpQuiet = false;
				this.pendingRealtimeSeq = 0;
			}
		}
		this.appendLog(
			"info",
			paused ? tr("已暂停自动同步。", "Auto-sync paused.") : tr("已恢复自动同步。", "Auto-sync resumed."),
		);
		await this.savePluginData();
		if (this.pluginUnloaded) return;
		this.restartPeriodicSync();
		this.refreshRealtimeConnection();
		this.notifyStatusListeners();
	}

	private recordPendingRename(oldPath: string, newPath: string): void {
		const fromPath = normalizeVaultRelPath(oldPath);
		const toPath = normalizeVaultRelPath(newPath);
		if (!fromPath || !toPath || fromPath === toPath) return;
		let rootFrom = fromPath;
		for (const [k, v] of this.pendingRenames.entries()) {
			if (normalizeVaultRelPath(v) === fromPath) {
				rootFrom = normalizeVaultRelPath(k);
				this.pendingRenames.delete(k);
				break;
			}
		}
		if (rootFrom === toPath) {
			this.pendingRenames.delete(rootFrom);
			return;
		}
		this.pendingRenames.set(rootFrom, toPath);
	}

	private queueFollowUpSync(
		reason: "manual" | "edit" | "realtime",
		quiet = false,
		realtimeSeq = 0,
	): void {
		const wasPending = this.pendingFollowUp;
		this.pendingFollowUp = true;
		if (realtimeSeq > this.pendingRealtimeSeq) {
			this.pendingRealtimeSeq = realtimeSeq;
		}
		if (!quiet || reason !== "realtime") {
			this.pendingFollowUpQuiet = false;
		} else if (!wasPending) {
			this.pendingFollowUpQuiet = true;
		}
		if (reason === "manual") {
			this.pendingFollowUpReason = "manual";
		} else if (reason === "edit" && this.pendingFollowUpReason !== "manual") {
			this.pendingFollowUpReason = "edit";
		} else if (
			reason === "realtime" &&
			this.pendingFollowUpReason !== "manual" &&
			this.pendingFollowUpReason !== "edit"
		) {
			this.pendingFollowUpReason = "realtime";
		}
	}

	private clearRealtimeDisconnectLogTimer(): void {
		if (this.realtimeDisconnectLogTimer !== null) {
			window.clearTimeout(this.realtimeDisconnectLogTimer);
			this.realtimeDisconnectLogTimer = null;
		}
	}

	scheduleRealtimeConnectionRefresh(delayMs = 700): void {
		if (this.pluginUnloaded) return;
		if (this.realtimeRefreshTimer !== null) {
			window.clearTimeout(this.realtimeRefreshTimer);
		}
		this.realtimeRefreshTimer = window.setTimeout(() => {
			this.realtimeRefreshTimer = null;
			if (!this.pluginUnloaded) {
				this.refreshRealtimeConnection();
			}
		}, delayMs);
	}

	getRealtimeState(): RealtimeState {
		return this.realtimeState;
	}

	refreshRealtimeConnection(forceReconnect = false): void {
		if (this.pluginUnloaded) return;
		if (this.realtimeRefreshTimer !== null) {
			window.clearTimeout(this.realtimeRefreshTimer);
			this.realtimeRefreshTimer = null;
		}
		const trimmedUrl = this.settings.serverUrl.trim();
		const urlCheck = validateServerUrl(trimmedUrl);
		const enabled =
			this.settings.realtimeSyncEnabled &&
			!this.settings.autoSyncPaused &&
			this.isConfigured() &&
			urlCheck.ok;

		if (!enabled) {
			this.clearRealtimeDisconnectLogTimer();
			this.realtimeDisconnectLogged = false;
			this.realtimeConnectFailureLogged = false;
			this.recentRealtimeDisconnects = [];
			this.realtime?.disconnect();
			this.realtime = null;
			this.realtimeState = "disconnected";
			this.lastRealtimeConfigKey = "";
			if (
				this.settings.realtimeSyncEnabled &&
				!this.settings.autoSyncPaused &&
				this.isConfigured() &&
				!urlCheck.ok
			) {
				if (this.lastInsecureUrlWarned !== trimmedUrl) {
					this.lastInsecureUrlWarned = trimmedUrl;
					this.appendLog(
						"warn",
						tr(
							`已阻止非安全实时连接：${urlCheck.error}`,
							`Blocked insecure realtime connection: ${urlCheck.error}`,
						),
					);
				}
			} else {
				this.lastInsecureUrlWarned = "";
			}
			this.notifyStatusListeners();
			return;
		}
		this.lastInsecureUrlWarned = "";

		const cfgKey = `${trimmedUrl}|${this.settings.syncToken}|${this.settings.deviceId}`;
		if (this.realtime && this.lastRealtimeConfigKey !== cfgKey) {
			this.clearRealtimeDisconnectLogTimer();
			this.realtimeDisconnectLogged = false;
			this.realtimeConnectFailureLogged = false;
			this.recentRealtimeDisconnects = [];
			this.realtime.disconnect();
			this.realtime = null;
		}

		let created = false;
		if (!this.realtime) {
			created = true;
			this.lastRealtimeConfigKey = cfgKey;
			this.realtime = new RealtimeSyncClient({
				getConfig: () =>
					!this.pluginUnloaded && this.isConfigured()
						? {
								serverUrl: this.settings.serverUrl,
								deviceId: this.settings.deviceId,
							}
						: null,
				getTicket: () => this.createApiClient().issueWsTicket(),
				getLastSeq: () => this.syncState.lastSeq,
				onRemoteChange: (event) => {
					if (this.pluginUnloaded || this.settings.autoSyncPaused || !this.isConfigured()) return;
					if (event.seq > 0 && event.seq <= this.syncState.lastSeq) return;
					const actionLabel =
						event.action === "delete"
							? tr("删除", "deleted")
							: event.action === "move"
								? tr("移动", "moved")
								: event.action === "restore"
									? tr("恢复版本", "restored")
									: tr("更新", "updated");
					if (this.syncing) {
						this.queueFollowUpSync("realtime", false, event.seq || 0);
						return;
					}
					this.appendLog(
						"info",
						tr(
							`[实时推送] 收到 ${event.actor || "云端"} ${actionLabel}「${event.path || "变更"}」(seq=${event.seq})，开始拉取...`,
							`[Realtime] ${event.actor || "cloud"} ${actionLabel} "${event.path || "change"}" (seq=${event.seq}), pulling...`,
						),
					);
					void this.triggerSync(false, "realtime");
				},
				onStateChange: (state, meta?: RealtimeStateMeta) => {
					if (this.pluginUnloaded) return;
					const prevState = this.realtimeState;
					if (prevState === state) return;
					this.realtimeState = state;
					if (state === "connected") {
						this.clearRealtimeDisconnectLogTimer();
						this.realtimeConnectFailureLogged = false;
						if (meta?.reconnected) {
							if (this.realtimeDisconnectLogged) {
								this.appendLog(
									"info",
									tr("[实时通道] WebSocket 已重新连接。", "[Realtime] WebSocket reconnected."),
								);
							}
							this.realtimeDisconnectLogged = false;
							if (!this.settings.autoSyncPaused && this.isConfigured()) {
								if (this.syncing) {
									this.queueFollowUpSync("realtime", true);
								} else {
									void this.triggerSync(false, "realtime", { quiet: true });
								}
							}
						} else {
							this.realtimeDisconnectLogged = false;
							this.appendLog(
								"info",
								tr(
									"[实时通道] WebSocket 已连接，监听云端变更通知。",
									"[Realtime] WebSocket connected; listening for cloud changes.",
								),
							);
						}
					} else if (state === "disconnected" && prevState === "connected") {
						const now = Date.now();
						const codePart = meta?.code !== undefined ? ` (code=${meta.code})` : "";
						this.recentRealtimeDisconnects = this.recentRealtimeDisconnects.filter(
							(ts) => now - ts < REALTIME_DISCONNECT_BURST_WINDOW_MS,
						);
						this.recentRealtimeDisconnects.push(now);

						if (this.recentRealtimeDisconnects.length >= REALTIME_DISCONNECT_BURST_THRESHOLD) {
							this.clearRealtimeDisconnectLogTimer();
							this.recentRealtimeDisconnects = [];
							this.realtimeDisconnectLogged = true;
							this.appendLog(
								"warn",
								tr(
									`[实时通道] WebSocket 近期多次断开${codePart}，准备重连...`,
									`[Realtime] WebSocket disconnected repeatedly${codePart}; reconnecting...`,
								),
							);
						} else {
							this.clearRealtimeDisconnectLogTimer();
							this.realtimeDisconnectLogTimer = window.setTimeout(() => {
								this.realtimeDisconnectLogTimer = null;
								if (this.pluginUnloaded || this.realtimeState === "connected") return;
								this.realtimeDisconnectLogged = true;
								this.appendLog(
									"warn",
									tr(
										`[实时通道] WebSocket 连接断开${codePart}，准备重连...`,
										`[Realtime] WebSocket disconnected${codePart}; reconnecting...`,
									),
								);
							}, REALTIME_DISCONNECT_LOG_DELAY_MS);
						}
					} else if (
						state === "disconnected" &&
						prevState === "connecting" &&
						meta?.code !== undefined &&
						!NON_RETRYING_REALTIME_CODES.has(meta.code) &&
						!this.realtimeConnectFailureLogged
					) {
						this.realtimeConnectFailureLogged = true;
						const reasonPart = meta.reason ? `: ${meta.reason}` : "";
						this.appendLog(
							"warn",
							tr(
								`[实时通道] WebSocket 连接失败 (code=${meta.code}${reasonPart})，稍后自动重试。`,
								`[Realtime] WebSocket connection failed (code=${meta.code}${reasonPart}); retrying...`,
							),
						);
					}
					this.notifyStatusListeners();
				},
				onLog: (msg, level = "warn") => {
					this.appendLog(level, msg);
				},
			});
		}

		if (!created && forceReconnect) {
			this.realtimeConnectFailureLogged = false;
			// Disconnect + connect cleanly revives a client previously stopped on auth errors (401/403).
			this.realtime.disconnect();
			this.realtime.connect();
		} else {
			this.realtime.connect();
		}
	}

	private createApiClient(): CloudSyncApiClient {
		return new CloudSyncApiClient(
			this.settings.serverUrl,
			this.settings.syncToken,
			this.settings.deviceId,
			{ isAborted: () => this.pluginUnloaded },
		);
	}

	async listFileRevisions(path: string): Promise<RevisionInfo[]> {
		if (this.pluginUnloaded) {
			throw new Error(tr("插件已卸载。", "Plugin is unloaded."));
		}
		return this.createApiClient().listRevisions(path);
	}

	async getRevisionText(path: string, version: number): Promise<string | null> {
		if (this.pluginUnloaded) {
			throw new Error(tr("插件已卸载。", "Plugin is unloaded."));
		}
		return this.createApiClient().getRevisionText(path, version);
	}

	async restoreFileRevision(path: string, version: number): Promise<boolean> {
		if (this.pluginUnloaded) {
			throw new Error(tr("插件已卸载。", "Plugin is unloaded."));
		}
		if (this.syncing || this.updatingPlugin) {
			throw new Error(
				this.updatingPlugin
					? tr(
							"正在更新插件，请稍后再恢复历史版本。",
							"Plugin update in progress; wait for it to finish before restoring a revision.",
						)
					: tr(
							"当前正在同步中，请等待同步完成后再恢复历史版本。",
							"Sync is currently in progress; wait for it to finish before restoring a revision.",
						),
			);
		}
		if (this.debounceTimer !== null) {
			window.clearTimeout(this.debounceTimer);
			this.debounceTimer = null;
		}
		const normalizedPath = normalizeVaultRelPath(path);
		this.pendingForcePullPaths.set(normalizedPath, Number.MAX_SAFE_INTEGER);
		let restoredSeq: number;
		try {
			const restored = await this.createApiClient().restoreRevision(path, version);
			restoredSeq = restored.seq;
			this.pendingForcePullPaths.set(normalizedPath, restoredSeq);
		} catch (err) {
			this.pendingForcePullPaths.delete(normalizedPath);
			throw err;
		}
		if (this.pluginUnloaded) return false;
		this.appendLog(
			"info",
			tr(
				`已请求恢复云端历史版本：${path} -> v${version}`,
				`Requested cloud revision restore: ${path} -> v${version}`,
			),
		);

		// If the server's WS broadcast already kicked off an overlapping sync, await it first
		// so we don't falsely report incomplete sync.
		if (this.activeSyncPromise) {
			await this.activeSyncPromise.catch(() => false);
			if (this.pluginUnloaded) return false;
			if (!this.pendingForcePullPaths.has(normalizedPath) && this.syncState.lastSeq >= restoredSeq) {
				return true;
			}
		}

		const ok = await this.triggerSync(false, "edit", {
			forcePullPaths: new Set([normalizedPath]),
		});
		if (!this.pendingForcePullPaths.has(normalizedPath)) {
			return ok || this.syncState.lastSeq >= restoredSeq;
		}
		return false;
	}

	getCachedQuota(): R2UsageInfo | null {
		return this.lastQuota;
	}

	isQuotaLimitReached(quota: R2UsageInfo | null = this.lastQuota): boolean {
		const threshold = this.settings.quotaStopPercent ?? 0;
		return threshold > 0 && quota !== null && quota.usedPercent >= threshold;
	}

	private getActiveQuotaPromise(): Promise<R2UsageInfo | null> | null {
		return this.quotaInFlight;
	}

	private showQuotaNotice(quota: R2UsageInfo): void {
		const src =
			quota.source === "cloudflare-api" ? tr("官方", "CF metrics") : tr("估算", "estimate");
		new Notice(
			tr(
				`R2 已用 ${formatQuotaBytes(quota.usedBytes)} / ${formatQuotaBytes(quota.freeQuotaBytes)}（${quota.usedPercent.toFixed(1)}% · ${src}）`,
				`R2 usage: ${formatQuotaBytes(quota.usedBytes)} / ${formatQuotaBytes(quota.freeQuotaBytes)} (${quota.usedPercent.toFixed(1)}% · ${src})`,
			),
			5000,
		);
	}

	async refreshR2Usage(forceRefresh = false, notify = false): Promise<R2UsageInfo | null> {
		if (this.pluginUnloaded) return null;
		if (!this.isConfigured()) {
			if (notify) {
				new Notice(
					tr("请先配置服务器地址与同步密钥。", "Configure server URL and sync token first."),
					4000,
				);
			}
			return null;
		}
		const inFlight = this.quotaInFlight;
		if (inFlight !== null) {
			if (!forceRefresh || this.quotaInFlightForced) {
				const existing = await inFlight;
				if (notify && existing && !this.pluginUnloaded) {
					this.showQuotaNotice(existing);
				}
				return existing;
			}
			// Caller requested forceRefresh while a cached lookup is running; await it then force refresh.
			await inFlight.catch(() => null);
			if (this.pluginUnloaded) return null;
			const nextInFlight = this.getActiveQuotaPromise();
			if (nextInFlight !== null) {
				const existing = await nextInFlight;
				if (notify && existing && !this.pluginUnloaded) {
					this.showQuotaNotice(existing);
				}
				return existing;
			}
		}

		this.quotaInFlightForced = forceRefresh;
		const run = (async () => {
			try {
				const quota = await this.createApiClient().getR2Usage(forceRefresh);
				if (this.pluginUnloaded) return null;
				this.lastQuota = quota;
				await this.savePluginData();
				this.notifyStatusListeners();
				if (notify && !this.pluginUnloaded) {
					this.showQuotaNotice(quota);
				}
				return quota;
			} catch (err) {
				if (this.pluginUnloaded) return null;
				const msg = err instanceof Error ? err.message : String(err);
				this.appendLog("warn", tr(`查询 R2 额度失败：${msg}`, `Failed to fetch R2 usage: ${msg}`));
				if (notify) {
					new Notice(tr(`查询 R2 额度失败：${msg}`, `Failed to fetch R2 usage: ${msg}`), 6000);
				}
				return null;
			} finally {
				this.quotaInFlight = null;
				this.quotaInFlightForced = false;
			}
		})();
		this.quotaInFlight = run;
		return run;
	}

	async maybeRefreshQuotaOnSettingsOpen(): Promise<void> {
		if (this.pluginUnloaded || !this.isConfigured()) return;
		if (!validateServerUrl(this.settings.serverUrl).ok) return;
		if (this.lastQuota && Date.now() - this.lastQuota.checkedAt < 5 * 60_000) return;
		await this.refreshR2Usage(false, false);
	}

	syncQuotaPolicyToServer(): void {
		if (this.pluginUnloaded || !this.isConfigured()) return;
		if (!validateServerUrl(this.settings.serverUrl).ok) return;
		if (this.quotaPolicyTimer !== null) {
			window.clearTimeout(this.quotaPolicyTimer);
		}
		this.quotaPolicyTimer = window.setTimeout(() => {
			this.quotaPolicyTimer = null;
			if (
				this.pluginUnloaded ||
				!this.isConfigured() ||
				!validateServerUrl(this.settings.serverUrl).ok
			) {
				return;
			}
			const quotaStopPercent = this.settings.quotaStopPercent;
			const rawQuotaGb = this.settings.quotaGb;
			const quotaGb = rawQuotaGb > 0 && rawQuotaGb < 0.1 ? 0.1 : rawQuotaGb;
			void this.createApiClient()
				.setR2QuotaPolicy({ quotaStopPercent, quotaGb })
				.then(() => {
					if (this.pluginUnloaded) return;
					this.appendLog(
						"info",
						tr(
							`已同步服务端 R2 额度策略：上限 ${quotaGb === 0 ? "服务端默认" : `${quotaGb} GB`}，保护阈值 ${quotaStopPercent === 0 ? "不限制" : `${quotaStopPercent}%`}`,
							`Synced server R2 quota policy: limit ${quotaGb === 0 ? "server default" : `${quotaGb} GB`}, threshold ${quotaStopPercent === 0 ? "unlimited" : `${quotaStopPercent}%`}`,
						),
					);
					void this.refreshR2Usage(true, false);
				})
				.catch((err) => {
					if (this.pluginUnloaded) return;
					const msg = err instanceof Error ? err.message : String(err);
					this.appendLog(
						"warn",
						tr(`同步服务端 R2 额度策略失败：${msg}`, `Failed to sync R2 quota policy: ${msg}`),
					);
				});
		}, 600);
	}

	private async maybeRefreshQuotaAfterSync(hasChanges: boolean): Promise<void> {
		if (this.pluginUnloaded || !this.isConfigured()) return;
		const threshold = this.settings.quotaStopPercent ?? 0;
		const nearLimit =
			threshold > 0 && this.lastQuota !== null && this.lastQuota.usedPercent >= Math.max(0, threshold - 5);
		const stale = !this.lastQuota || Date.now() - this.lastQuota.checkedAt >= 15 * 60_000;
		if (!this.lastQuota || (hasChanges && (stale || nearLimit))) {
			await this.refreshR2Usage(hasChanges && nearLimit, false);
		}
	}

	refreshStatusBar(): void {
		if (this.pluginUnloaded || !this.statusBar) return;
		this.statusBar.refresh({
			snapshot: this.snapshot,
			trackedCount: Object.keys(this.syncState.syncedFiles).length,
			autoSyncPaused: this.settings.autoSyncPaused,
			realtimeSyncEnabled: this.settings.realtimeSyncEnabled,
			realtimeState: this.realtimeState,
			lastQuota: this.lastQuota,
			quotaStopPercent: this.settings.quotaStopPercent,
			quotaLimitReached: this.isQuotaLimitReached(this.lastQuota),
		});
	}

	refreshLocaleUI(): void {
		if (this.pluginUnloaded) return;
		this.ribbonEl?.setAttribute("aria-label", tr("立即同步云端库", "Sync vault with cloud"));
		this.notifyStatusListeners();
	}

	refreshLargeTransferThreshold(): void {
		this.transferPill?.refreshThreshold();
	}

	hideLargeTransferIndicator(): void {
		this.transferPill?.hide();
	}

	private isConfigured(): boolean {
		return Boolean(this.settings.serverUrl && this.settings.syncToken);
	}

	private getIgnoredPaths(): string[] {
		const text = this.settings.ignoredPathsText;
		if (this.cachedIgnoredPathsText === text) {
			return this.cachedIgnoredPaths;
		}
		this.cachedIgnoredPathsText = text;
		this.cachedIgnoredPaths = text
			.split(/\r?\n/)
			.map((l) => l.trim())
			.filter(Boolean);
		return this.cachedIgnoredPaths;
	}

	private async loadPluginData(): Promise<void> {
		const raw = (await this.loadData()) as unknown;
		const hydrated = hydratePersistedData(raw, generateDeviceId);
		this.settings = hydrated.settings;
		setLocale(this.settings.language);
		this.syncState = hydrated.syncState;
		this.snapshot.lastSyncAt = hydrated.lastSyncAt;
		this.snapshot.lastStats = hydrated.lastStats;
		this.snapshot.lastChangeAt = hydrated.lastChangeAt;
		this.snapshot.lastChangeStats = hydrated.lastChangeStats;
		this.snapshot.lastError = hydrated.lastError;
		this.snapshot.logs = hydrated.logs;
		this.snapshot.status = hydrated.status;
		this.lastQuota = hydrated.lastQuota;
		this.lastPersistedAt = hydrated.lastSyncAt ?? 0;
	}

	async savePluginData(): Promise<void> {
		if (this.pluginUnloaded) return;
		if (this.logSaveTimer !== null) {
			window.clearTimeout(this.logSaveTimer);
			this.logSaveTimer = null;
		}
		return this.saver.save();
	}

	async resetSyncCursor(): Promise<boolean> {
		if (this.pluginUnloaded || this.syncing || this.updatingPlugin) return false;
		this.syncState = { lastSeq: 0, syncedFiles: {} };
		this.pendingRenames.clear();
		this.pendingForcePullPaths.clear();
		this.pendingFollowUp = false;
		this.pendingFollowUpReason = null;
		this.pendingFollowUpQuiet = false;
		this.pendingRealtimeSeq = 0;
		this.snapshot.lastSyncAt = null;
		this.snapshot.lastError = null;
		this.snapshot.lastStats = null;
		this.snapshot.lastChangeAt = null;
		this.snapshot.lastChangeStats = null;
		this.snapshot.status = "idle";
		this.appendLog(
			"info",
			tr(
				"已重置本地同步游标，下次同步将全量比对。",
				"Local sync cursor reset; next sync will reconcile all files.",
			),
		);
		await this.savePluginData();
		if (this.pluginUnloaded) return false;
		this.notifyStatusListeners();
		return true;
	}

	private clearPeriodicSyncTimer(): void {
		if (this.intervalId !== null) {
			window.clearInterval(this.intervalId);
			this.intervalId = null;
		}
	}

	restartPeriodicSync(): void {
		this.clearPeriodicSyncTimer();
		if (this.pluginUnloaded || !this.layoutReady || this.settings.autoSyncPaused) return;
		const minutes = this.settings.autoSyncIntervalMinutes;
		if (minutes > 0) {
			this.intervalId = window.setInterval(() => {
				if (
					!this.pluginUnloaded &&
					this.layoutReady &&
					!this.settings.autoSyncPaused &&
					this.isConfigured()
				) {
					void this.triggerSync(false, "auto");
				}
			}, minutes * 60 * 1000);
		}
	}

	private scheduleDebouncedSync(): void {
		if (this.pluginUnloaded || !this.layoutReady || this.settings.autoSyncPaused || !this.isConfigured()) {
			return;
		}
		const delaySec = this.settings.syncOnEditDebounceSeconds;
		if (delaySec <= 0) return;

		if (this.debounceTimer !== null) {
			window.clearTimeout(this.debounceTimer);
		}
		this.debounceTimer = window.setTimeout(() => {
			this.debounceTimer = null;
			if (!this.pluginUnloaded && this.layoutReady && !this.settings.autoSyncPaused) {
				void this.triggerSync(false, "edit");
			}
		}, delaySec * 1000);
	}

	async testConnection(): Promise<void> {
		if (this.pluginUnloaded || this.updatingPlugin) return;
		if (!this.isConfigured()) {
			new Notice(
				tr("请先填写服务器地址与同步密钥。", "Enter server URL and sync token first."),
				4000,
			);
			return;
		}
		if (this.testingConnection) return;

		this.testingConnection = true;
		this.notifyStatusListeners();
		const checkingNotice = this.createPersistentNotice(
			tr("正在测试连接云端服务...", "Testing cloud connection..."),
		);

		try {
			const client = this.createApiClient();
			const res = await client.checkStatus();
			this.dismissPersistentNotice(checkingNotice);
			if (this.pluginUnloaded) return;
			this.appendLog(
				"info",
				tr(
					`连接测试成功（云端最新游标 seq=${res.latestSeq}）`,
					`Connection test succeeded (server seq=${res.latestSeq})`,
				),
			);
			new Notice(
				tr(
					`连接成功（云端最新游标 seq=${res.latestSeq}）。`,
					`Connected (latest server cursor seq=${res.latestSeq}).`,
				),
				5000,
			);
			void this.refreshR2Usage(false, false);
			if (this.settings.realtimeSyncEnabled && !this.settings.autoSyncPaused) {
				this.refreshRealtimeConnection(true);
			}
		} catch (err) {
			this.dismissPersistentNotice(checkingNotice);
			if (this.pluginUnloaded) return;
			const msg = err instanceof Error ? err.message : String(err);
			this.appendLog("error", tr(`连接测试失败：${msg}`, `Connection test failed: ${msg}`));
			new Notice(tr(`连接失败：${msg}`, `Connection failed: ${msg}`), 8000);
		} finally {
			this.testingConnection = false;
			this.notifyStatusListeners();
		}
	}

	async triggerSync(
		manual: boolean,
		reason: "manual" | "edit" | "realtime" | "auto" = manual ? "manual" : "auto",
		options?: { allowMassDelete?: boolean; forcePullPaths?: ReadonlySet<string>; quiet?: boolean },
	): Promise<boolean> {
		if (this.pluginUnloaded) return false;
		if (this.updatingPlugin) {
			if (manual) {
				new Notice(
					tr(
						"正在更新插件，请等待更新完成后再同步。",
						"Plugin update in progress; please wait until it finishes before syncing.",
					),
					4000,
				);
			}
			return false;
		}
		if (!this.isConfigured()) {
			if (manual) {
				new Notice(
					tr(
						"请先在 Cloudflare R2 Sync 设置页填写服务器地址与同步密钥。",
						"Configure server URL and sync token in Cloudflare R2 Sync settings first.",
					),
					5000,
				);
			}
			return false;
		}

		if (this.syncing) {
			if (manual) {
				this.queueFollowUpSync("manual");
			} else if (reason === "edit" || reason === "realtime") {
				this.queueFollowUpSync(reason, Boolean(options?.quiet));
			}
			if (manual) {
				new Notice(
					tr(
						"正在同步中，请稍候（本轮结束后会自动补充同步）。",
						"Sync already in progress (a follow-up pass will run automatically).",
					),
					3000,
				);
			}
			return false;
		}

		const runPromise = this.executeSyncRun(manual, reason, options);
		this.activeSyncPromise = runPromise;
		try {
			return await runPromise;
		} finally {
			if (this.activeSyncPromise === runPromise) {
				this.activeSyncPromise = null;
			}
		}
	}

	private async executeSyncRun(
		manual: boolean,
		reason: "manual" | "edit" | "realtime" | "auto",
		options?: { allowMassDelete?: boolean; forcePullPaths?: ReadonlySet<string>; quiet?: boolean },
	): Promise<boolean> {
		const startedAt = Date.now();
		const prevLastSeq = this.syncState.lastSeq;
		const prevTrackedCount = Object.keys(this.syncState.syncedFiles).length;
		const prevHadError = Boolean(this.snapshot.lastError);
		const syncMode: "full" | "pull-only" =
			!manual &&
			reason === "realtime" &&
			this.debounceTimer === null &&
			this.pendingRenames.size === 0 &&
			this.pendingForcePullPaths.size === 0
				? "pull-only"
				: "full";

		this.syncing = true;
		this.ribbonEl?.addClass("cloud-sync-spinning");
		if (manual) {
			this.snapshot.status = "syncing";
			this.snapshot.lastError = null;
			this.appendLog("info", tr("开始手动同步...", "Starting manual sync..."));
		}
		this.snapshot.phase = "connecting";
		this.snapshot.current = 0;
		this.snapshot.total = 0;
		this.snapshot.currentPath = undefined;
		this.snapshot.chunkCurrent = undefined;
		this.snapshot.chunkTotal = undefined;
		if (manual) {
			this.notifyStatusListeners();
		}

		const progressNotice = manual
			? this.createPersistentNotice(
					tr("正在连接云端同步服务...", "Connecting to cloud sync service..."),
				)
			: null;
		let lastUiUpdateAt = 0;
		let hadFatalError = false;

		const updateProgress = (ev: SyncProgressEvent) => {
			if (this.pluginUnloaded) return;
			if (ev.total > 0 && this.snapshot.status !== "syncing") {
				this.snapshot.status = "syncing";
			}
			this.snapshot.phase = ev.phase;
			this.snapshot.current = ev.current;
			this.snapshot.total = ev.total;
			this.snapshot.currentPath = ev.currentPath;
			this.snapshot.chunkCurrent = ev.chunkCurrent;
			this.snapshot.chunkTotal = ev.chunkTotal;

			const now = Date.now();
			const hasActiveWork = manual || ev.total > 0 || ev.chunkTotal !== undefined;
			const isChunkBoundary =
				ev.chunkTotal !== undefined &&
				(ev.chunkCurrent === 0 || ev.chunkCurrent === 1 || ev.chunkCurrent === ev.chunkTotal);
			const shouldUpdateUi =
				hasActiveWork &&
				(now - lastUiUpdateAt >= 300 ||
					ev.phase === "connecting" ||
					ev.phase === "done" ||
					isChunkBoundary);
			if (!shouldUpdateUi) return;

			lastUiUpdateAt = now;
			if (progressNotice) {
				const shortName = ev.currentPath ? truncateLabel(basenameOf(ev.currentPath), 28) : "";
				const filePart = shortName ? tr(`\n当前：${shortName}`, `\nFile: ${shortName}`) : "";
				const countPart = ev.total > 0 ? ` (${ev.current}/${ev.total})` : "";
				const chunkPart = ev.chunkTotal
					? tr(
							`\n分片：${ev.chunkCurrent ?? 0}/${ev.chunkTotal}`,
							`\nChunk: ${ev.chunkCurrent ?? 0}/${ev.chunkTotal}`,
						)
					: "";
				progressNotice.setMessage(
					`${formatPhaseLabel(ev.phase)}${countPart}${filePart}${chunkPart}`,
				);
			}
			this.notifyStatusListeners();
		};

		try {
			// Check locally cached R2 quota; when blocked, refresh on manual sync or after cooldown so remote cleanup unblocks auto-sync,
			// and still allow pulls & remote deletions so users can free space locally.
			let uploadsBlocked = this.isQuotaLimitReached(this.lastQuota);
			if (
				uploadsBlocked &&
				(manual || !this.lastQuota || Date.now() - this.lastQuota.checkedAt >= BLOCKED_QUOTA_REFRESH_MS)
			) {
				await this.refreshR2Usage(true, false);
				if (this.pluginUnloaded) {
					this.dismissPersistentNotice(progressNotice);
					return false;
				}
				uploadsBlocked = this.isQuotaLimitReached(this.lastQuota);
			}

			let serverQuotaExceeded = false;
			const effectiveForcePullPaths = new Set<string>([
				...this.pendingForcePullPaths.keys(),
				...(options?.forcePullPaths ?? []),
			]);
			const usedRenames = new Map(this.pendingRenames);
			const client = this.createApiClient();
			const vaultIO = createObsidianVaultIO(this.app.vault, this.writeTracker);
			const engine = new SyncEngine(vaultIO, client, {
				deviceId: this.settings.deviceId,
				ignoredPaths: this.getIgnoredPaths(),
				configDir: this.app.vault.configDir,
				pendingRenames: usedRenames,
				allowMassDelete: options?.allowMassDelete,
				blockUploads: uploadsBlocked,
				forcePullPaths: effectiveForcePullPaths.size > 0 ? effectiveForcePullPaths : undefined,
				maxFileSizeBytes: (this.settings.maxFileSizeMB ?? 200) * 1024 * 1024,
				mode: syncMode,
				isAborted: () => this.pluginUnloaded,
				onQuotaExceeded: () => {
					serverQuotaExceeded = true;
				},
				onProgress: async (partialState) => {
					if (this.pluginUnloaded) return;
					this.syncState = partialState;
					await this.savePluginData();
				},
				onStatus: updateProgress,
				onTransfer: (ev) => {
					this.transferPill?.handleEvent(ev, manual);
				},
				onLog: (msg, level = "info") => {
					if (this.pluginUnloaded) return;
					this.appendLog(level, msg);
				},
			});

			const { nextState, stats } = await engine.runSync(this.syncState);
			if (this.pluginUnloaded) {
				this.dismissPersistentNotice(progressNotice);
				return false;
			}
			this.syncState = nextState;
			reconcilePendingRenames(this.pendingRenames, usedRenames, nextState.syncedFiles);
			const erroredPaths = new Set(stats.errors.map((e) => normalizeVaultRelPath(e.path)));
			for (const [forcePath, targetSeq] of this.pendingForcePullPaths.entries()) {
				if (nextState.lastSeq >= targetSeq && !erroredPaths.has(forcePath)) {
					this.pendingForcePullPaths.delete(forcePath);
				}
			}

			if (serverQuotaExceeded || (uploadsBlocked && (stats.deletedRemote > 0 || stats.deletedLocal > 0))) {
				await this.refreshR2Usage(true, false);
				if (this.pluginUnloaded) {
					this.dismissPersistentNotice(progressNotice);
					return false;
				}
			}

			const hasChanges =
				stats.pulled +
					stats.pushed +
					stats.moved +
					stats.merged +
					stats.deletedLocal +
					stats.deletedRemote >
				0;
			const hasNotableEvent =
				hasChanges ||
				stats.errors.length > 0 ||
				stats.conflicts > 0 ||
				stats.skippedTooLarge > 0 ||
				Boolean(stats.quotaBlocked);

			this.snapshot.lastSyncAt = Date.now();
			this.snapshot.lastStats = stats;
			if (hasNotableEvent) {
				this.snapshot.lastChangeAt = this.snapshot.lastSyncAt;
				this.snapshot.lastChangeStats = stats;
			}
			this.snapshot.currentPath = undefined;
			this.snapshot.chunkCurrent = undefined;
			this.snapshot.chunkTotal = undefined;

			this.dismissPersistentNotice(progressNotice);

			if (stats.quotaBlocked || serverQuotaExceeded) {
				const freedEnoughQuota =
					!serverQuotaExceeded &&
					stats.deletedRemote > 0 &&
					this.lastQuota !== null &&
					!this.isQuotaLimitReached(this.lastQuota);
				if (freedEnoughQuota) {
					this.snapshot.lastError = null;
					this.snapshot.phase = "done";
					this.snapshot.status = stats.errors.length > 0 ? "partial_error" : "success";
					this.appendLog(
						"info",
						tr(
							"云端删除已释放足够 R2 空间，自动继续上传剩余本地变更...",
							"Remote deletions freed R2 space; automatically resuming pending uploads...",
						),
					);
					await this.savePluginData();
					this.queueFollowUpSync(manual ? "manual" : "edit");
					return stats.errors.length === 0;
				}
				const quotaMsg = this.lastQuota
					? tr(
							`R2 已用额度 ${formatQuotaBytes(this.lastQuota.usedBytes)} / ${formatQuotaBytes(this.lastQuota.freeQuotaBytes)}（${this.lastQuota.usedPercent.toFixed(1)}%），已达到停止阈值 ${this.settings.quotaStopPercent}%。`,
							`R2 usage ${formatQuotaBytes(this.lastQuota.usedBytes)} / ${formatQuotaBytes(this.lastQuota.freeQuotaBytes)} (${this.lastQuota.usedPercent.toFixed(1)}%) reached ${this.settings.quotaStopPercent}% limit.`,
						)
					: tr(
							"R2 存储额度已达上限，已停止上传（仍支持拉取与删除云端文件）。",
							"R2 storage quota reached; uploads paused (pulls and deletions still work).",
						);
				this.snapshot.status = "error";
				this.snapshot.phase = "error";
				this.snapshot.lastError = quotaMsg;
				this.appendLog(
					"error",
					tr(
						`${quotaMsg} 已暂停上传（拉取与删除已正常执行）。`,
						`${quotaMsg} Uploads paused (pulls & deletions ran normally).`,
					),
				);
				await this.savePluginData();
				if (manual && !this.pluginUnloaded) {
					new Notice(
						tr(
							`${quotaMsg}\n请删除不需要的文件、调高额度上限或设为 0 后再同步。`,
							`${quotaMsg}\nDelete unused files, raise the cap in settings, or set to 0.`,
						),
						9000,
					);
				}
				return false;
			}

			this.snapshot.lastError = null;
			this.snapshot.phase = "done";
			this.snapshot.status = stats.errors.length > 0 ? "partial_error" : "success";

			const durationText = formatDurationMs(Date.now() - startedAt);
			const summaryText = formatSyncSummaryParts(stats);
			const sampleFiles = (stats.changedFiles ?? [])
				.slice(0, 3)
				.map((item) => basenameOf(item.path))
				.filter(Boolean);
			const sampleNote =
				sampleFiles.length > 0
					? tr(
							`（${sampleFiles.join("、")}${(stats.changedFiles?.length ?? 0) > 3 ? ` 等 ${stats.changedFiles?.length} 个` : ""}）`,
							` (${sampleFiles.join(", ")}${(stats.changedFiles?.length ?? 0) > 3 ? ` +${(stats.changedFiles?.length ?? 0) - 3} more` : ""})`,
						)
					: "";

			if (stats.errors.length === 0 && (hasChanges || manual)) {
				this.statusBar?.flashQuotaReminder(this.lastQuota !== null);
			}

			const quotaNote = this.lastQuota
				? ` · R2 ${formatQuotaBytes(this.lastQuota.usedBytes)}/${formatQuotaBytes(this.lastQuota.freeQuotaBytes)} (${this.lastQuota.usedPercent.toFixed(1)}%)`
				: "";

			const firstErr = stats.errors[0];
			if (firstErr) {
				this.appendLog(
					"warn",
					tr(
						`同步部分失败（${durationText}）：${summaryText}${sampleNote}，游标 seq=${stats.latestSeq}`,
						`Sync completed with errors (${durationText}): ${summaryText}${sampleNote}, seq=${stats.latestSeq}`,
					),
				);
				new Notice(
					tr(
						`同步完成但有 ${stats.errors.length} 个文件失败（${summaryText}）\n首个失败：${firstErr.path} (${firstErr.message})`,
						`Sync finished with ${stats.errors.length} error(s) (${summaryText})\nFirst: ${firstErr.path} (${firstErr.message})`,
					),
					10000,
				);
			} else if (stats.conflicts > 0) {
				this.appendLog(
					"warn",
					tr(
						`同步完成（${durationText}，生成 ${stats.conflicts} 个冲突副本）：${summaryText}${sampleNote}，游标 seq=${stats.latestSeq}`,
						`Sync complete (${durationText}, ${stats.conflicts} conflict copies): ${summaryText}${sampleNote}, seq=${stats.latestSeq}`,
					),
				);
				new Notice(
					tr(
						`同步完成，生成了 ${stats.conflicts} 个冲突副本（${summaryText}）`,
						`Sync finished with ${stats.conflicts} conflict copy/copies (${summaryText})`,
					),
					9000,
				);
			} else if (manual) {
				this.appendLog(
					"info",
					tr(
						`手动同步完成（${durationText}）：${summaryText}${sampleNote}，游标 seq=${stats.latestSeq}`,
						`Manual sync complete (${durationText}): ${summaryText}${sampleNote}, seq=${stats.latestSeq}`,
					),
				);
				new Notice(
					tr(
						`同步完成（${durationText}）：${summaryText}${sampleNote}（游标 seq=${stats.latestSeq}${quotaNote}）`,
						`Sync complete (${durationText}): ${summaryText}${sampleNote} (seq=${stats.latestSeq}${quotaNote})`,
					),
					6000,
				);
			} else if (reason === "realtime") {
				if (hasNotableEvent || !options?.quiet) {
					this.appendLog(
						"info",
						tr(
							`实时拉取完成（${durationText}）：${summaryText}${sampleNote}，游标 seq=${stats.latestSeq}`,
							`Realtime pull complete (${durationText}): ${summaryText}${sampleNote}, seq=${stats.latestSeq}`,
						),
					);
				}
			} else if (hasNotableEvent) {
				this.appendLog(
					"info",
					tr(
						`自动同步完成（${durationText}）：${summaryText}${sampleNote}，游标 seq=${stats.latestSeq}`,
						`Auto-sync complete (${durationText}): ${summaryText}${sampleNote}, seq=${stats.latestSeq}`,
					),
				);
			}

			// Avoid rewriting data.json on no-op periodic/quiet background polls (throttle pure lastSyncAt writes to >=15m).
			const stateChanged =
				nextState.lastSeq !== prevLastSeq ||
				Object.keys(nextState.syncedFiles).length !== prevTrackedCount;
			const isNoopBackground = !manual && !hasNotableEvent && !prevHadError && !stateChanged;
			const skipPersist =
				isNoopBackground &&
				(Boolean(options?.quiet) ||
					Date.now() - this.lastPersistedAt < NOOP_LAST_SYNC_PERSIST_INTERVAL_MS);
			if (!skipPersist) {
				await this.savePluginData();
				if (this.pluginUnloaded) {
					return false;
				}
			}

			void this.maybeRefreshQuotaAfterSync(hasChanges);
			return stats.errors.length === 0;
		} catch (err) {
			hadFatalError = true;
			this.dismissPersistentNotice(progressNotice);
			if (this.pluginUnloaded) return false;
			const msg = err instanceof Error ? err.message : String(err);
			this.snapshot.status = "error";
			this.snapshot.phase = "error";
			this.snapshot.lastError = msg;
			this.snapshot.currentPath = undefined;
			this.snapshot.chunkCurrent = undefined;
			this.snapshot.chunkTotal = undefined;
			this.appendLog("error", tr(`同步中断：${msg}`, `Sync aborted: ${msg}`));
			if (err instanceof MassDeleteGuardError) {
				this.pendingFollowUp = false;
				this.pendingFollowUpReason = null;
				this.pendingFollowUpQuiet = false;
				this.pendingRealtimeSeq = 0;
				if (this.debounceTimer !== null) {
					window.clearTimeout(this.debounceTimer);
					this.debounceTimer = null;
				}
				this.settings.autoSyncPaused = true;
				this.restartPeriodicSync();
				this.refreshRealtimeConnection();
				await this.savePluginData();
				if (!this.pluginUnloaded && !this.massDeleteModal) {
					const modal = new MassDeleteConfirmModal(this.app, this, err, () => {
						if (this.massDeleteModal === modal) {
							this.massDeleteModal = null;
						}
					});
					this.massDeleteModal = modal;
					modal.open();
				}
				return false;
			}
			await this.savePluginData();
			console.error("Cloudflare R2 Sync error:", err);
			if (manual && !this.pluginUnloaded) {
				new Notice(tr(`同步失败：${msg}`, `Sync failed: ${msg}`), 10000);
			}
			return false;
		} finally {
			this.hideLargeTransferIndicator();
			this.syncing = false;
			this.lastSyncFinishedAt = Date.now();
			if (!this.pluginUnloaded) {
				this.ribbonEl?.removeClass("cloud-sync-spinning");
				this.notifyStatusListeners();
				if (this.pendingFollowUp) {
					const followReason = this.pendingFollowUpReason ?? "edit";
					const followQuiet = this.pendingFollowUpQuiet;
					const followRealtimeSeq = this.pendingRealtimeSeq;
					this.pendingFollowUp = false;
					this.pendingFollowUpReason = null;
					this.pendingFollowUpQuiet = false;
					this.pendingRealtimeSeq = 0;
					const allowedWhilePaused = followReason === "manual" || !this.settings.autoSyncPaused;
					const staleRealtimeOnly =
						followReason === "realtime" &&
						followRealtimeSeq > 0 &&
						this.syncState.lastSeq >= followRealtimeSeq;
					if (!hadFatalError && allowedWhilePaused && !staleRealtimeOnly) {
						void this.triggerSync(
							followReason === "manual",
							followReason,
							followQuiet ? { quiet: true } : undefined,
						);
					}
				}
			}
		}
	}
}
