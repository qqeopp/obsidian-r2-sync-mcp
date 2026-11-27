import { Notice, Platform, Plugin, setIcon, TAbstractFile, TFile } from "obsidian";
import { CloudSyncApiClient, type R2UsageInfo } from "./api-client";
import {
	basenameOf,
	formatClock,
	formatDurationMs,
	formatPhaseLabel,
	formatQuotaBytes,
	formatSyncSummaryParts,
	parseBoundedInt,
	parseBoundedNumber,
	sanitizeDeviceId,
	truncateLabel,
	validateServerUrl,
} from "./format";
import { type PluginLanguage, setLocale, tr } from "./i18n";
import { MassDeleteConfirmModal, SyncStatusModal } from "./modals";
import { RealtimeSyncClient, type RealtimeState } from "./realtime";
import { RevisionHistoryModal } from "./revisions-modal";
import {
	CloudSyncSettingTab,
	type CloudSyncSettings,
	DEFAULT_SETTINGS,
	generateDeviceId,
} from "./settings";
import {
	MassDeleteGuardError,
	type RevisionInfo,
	shouldIgnorePath,
	SyncEngine,
	type SyncProgressEvent,
	type SyncState,
	type SyncStats,
} from "./sync-engine";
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

interface PersistedPluginData {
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

export default class ObsidianCloudSyncPlugin extends Plugin {
	settings: CloudSyncSettings = { ...DEFAULT_SETTINGS };
	syncState: SyncState = { ...DEFAULT_SYNC_STATE, syncedFiles: {} };

	private pluginUnloaded = false;
	private statusBarEl: HTMLElement | null = null;
	private statusBarIconEl: HTMLElement | null = null;
	private statusBarTextEl: HTMLElement | null = null;
	private lastStatusBarIcon = "";
	private ribbonEl: HTMLElement | null = null;
	private syncing = false;
	private testingConnection = false;
	private pendingFollowUp = false;
	private pendingFollowUpReason: "manual" | "edit" | "realtime" | "auto" = "edit";
	private debounceTimer: number | null = null;
	private logSaveTimer: number | null = null;
	private intervalId: number | null = null;
	private statusListeners = new Set<() => void>();
	private lastSyncFinishedAt = 0;
	private writeTracker = new InternalWriteTracker();
	private pendingRenames = new Map<string, string>();
	private realtime: RealtimeSyncClient | null = null;
	private realtimeState: RealtimeState = "disconnected";
	private lastRealtimeConfigKey = "";
	private lastQuota: R2UsageInfo | null = null;
	private quotaInFlight: Promise<R2UsageInfo | null> | null = null;
	private statusBarReminderUntil = 0;
	private statusBarReminderTimer: number | null = null;
	private quotaPolicyTimer: number | null = null;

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
		await this.loadPluginData();
		if (this.pluginUnloaded) return;

		this.register(() => {
			this.clearPeriodicSyncTimer();
		});

		if (!Platform.isMobile) {
			this.statusBarEl = this.addStatusBarItem();
			this.statusBarEl.addClass("cloud-sync-status");
			this.statusBarIconEl = this.statusBarEl.createSpan({ cls: "cloud-sync-status-icon" });
			this.statusBarTextEl = this.statusBarEl.createSpan({ cls: "cloud-sync-status-text" });
			this.statusBarEl.onClickEvent(() => {
				if (this.snapshot.status === "error" || this.snapshot.status === "partial_error") {
					new SyncStatusModal(this.app, this).open();
				} else {
					void this.triggerSync(true);
				}
			});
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
						tr("请先配置服务器地址与 Sync token。", "Configure Server URL and Sync token first."),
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

		this.registerEvent(
			this.app.workspace.on("file-menu", (menu, file) => {
				if (!(file instanceof TFile) || !this.isConfigured()) return;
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

		const ignoreOpts = () => ({
			configDir: this.app.vault.configDir,
		});

		const scheduleOnEvent = (file: TAbstractFile, eventType: "write" | "delete" = "write") => {
			if (this.pluginUnloaded || this.settings.autoSyncPaused) return;
			if (shouldIgnorePath(file.path, this.getIgnoredPaths(), ignoreOpts())) return;
			if (this.writeTracker.isInternalFile(file, eventType)) return;
			this.scheduleDebouncedSync();
		};

		this.registerEvent(this.app.vault.on("create", (f) => scheduleOnEvent(f, "write")));
		this.registerEvent(this.app.vault.on("modify", (f) => scheduleOnEvent(f, "write")));
		this.registerEvent(this.app.vault.on("delete", (f) => scheduleOnEvent(f, "delete")));
		this.registerEvent(
			this.app.vault.on("rename", (file, oldPath) => {
				if (this.pluginUnloaded) return;
				if (
					file instanceof TFile &&
					!this.writeTracker.isInternalFile(file, "write") &&
					!this.writeTracker.isInternalPath(oldPath)
				) {
					const ignored = this.getIgnoredPaths();
					if (
						!shouldIgnorePath(oldPath, ignored, ignoreOpts()) &&
						!shouldIgnorePath(file.path, ignored, ignoreOpts())
					) {
						this.recordPendingRename(oldPath, file.path);
					}
				}
				scheduleOnEvent(file, "write");
			}),
		);

		// Pull remote / AI MCP updates whenever user switches back to the app on mobile or desktop.
		const triggerFocusSync = () => {
			if (
				this.pluginUnloaded ||
				this.settings.autoSyncPaused ||
				!this.isConfigured()
			) {
				return;
			}
			this.realtime?.reconnectNow();
			if (this.syncing) return;
			if (Date.now() - this.lastSyncFinishedAt < FOCUS_SYNC_COOLDOWN_MS) return;
			void this.triggerSync(false, "auto");
		};
		this.registerDomEvent(window, "focus", triggerFocusSync);
		this.registerDomEvent(window, "online", () => {
			if (this.pluginUnloaded) return;
			this.realtime?.reconnectNow();
			triggerFocusSync();
		});
		this.registerDomEvent(activeDocument, "visibilitychange", () => {
			if (activeDocument.visibilityState === "visible") {
				triggerFocusSync();
			}
		});

		this.restartPeriodicSync();

		this.app.workspace.onLayoutReady(() => {
			if (this.pluginUnloaded) return;
			this.refreshRealtimeConnection();
			if (this.settings.syncOnStartup && !this.settings.autoSyncPaused && this.isConfigured()) {
				void this.triggerSync(false, "auto");
			}
		});
	}

	onunload(): void {
		this.pluginUnloaded = true;
		if (this.debounceTimer !== null) {
			window.clearTimeout(this.debounceTimer);
			this.debounceTimer = null;
		}
		if (this.logSaveTimer !== null) {
			window.clearTimeout(this.logSaveTimer);
			this.logSaveTimer = null;
		}
		this.clearPeriodicSyncTimer();
		if (this.statusBarReminderTimer !== null) {
			window.clearTimeout(this.statusBarReminderTimer);
			this.statusBarReminderTimer = null;
		}
		if (this.quotaPolicyTimer !== null) {
			window.clearTimeout(this.quotaPolicyTimer);
			this.quotaPolicyTimer = null;
		}
		this.realtime?.disconnect();
		this.realtime = null;
		this.statusListeners.clear();
		this.pendingRenames.clear();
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
		this.snapshot.logs = [];
		void this.savePluginData();
		this.notifyStatusListeners();
	}

	async setAutoSyncPaused(paused: boolean): Promise<void> {
		if (this.pluginUnloaded) return;
		this.settings.autoSyncPaused = paused;
		if (paused && this.debounceTimer !== null) {
			window.clearTimeout(this.debounceTimer);
			this.debounceTimer = null;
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
		if (!oldPath || !newPath || oldPath === newPath) return;
		let rootFrom = oldPath;
		for (const [k, v] of this.pendingRenames.entries()) {
			if (v === oldPath) {
				rootFrom = k;
				this.pendingRenames.delete(k);
				break;
			}
		}
		if (rootFrom === newPath) {
			this.pendingRenames.delete(rootFrom);
			return;
		}
		this.pendingRenames.set(rootFrom, newPath);
	}

	getRealtimeState(): RealtimeState {
		return this.realtimeState;
	}

	refreshRealtimeConnection(): void {
		if (this.pluginUnloaded) return;
		const urlCheck = validateServerUrl(this.settings.serverUrl);
		const enabled =
			this.settings.realtimeSyncEnabled &&
			!this.settings.autoSyncPaused &&
			this.isConfigured() &&
			urlCheck.ok;

		if (!enabled) {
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
				this.appendLog(
					"warn",
					tr(`已阻止非安全实时连接：${urlCheck.error}`, `Blocked insecure realtime connection: ${urlCheck.error}`),
				);
			}
			this.notifyStatusListeners();
			return;
		}

		const cfgKey = `${this.settings.serverUrl.trim()}|${this.settings.syncToken}|${this.settings.deviceId}`;
		if (this.realtime && this.lastRealtimeConfigKey !== cfgKey) {
			this.realtime.disconnect();
			this.realtime = null;
		}

		if (!this.realtime) {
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
					const actionLabel =
						event.action === "delete"
							? tr("删除", "deleted")
							: event.action === "move"
								? tr("移动", "moved")
								: event.action === "restore"
									? tr("恢复版本", "restored")
									: tr("更新", "updated");
					if (this.syncing) {
						this.pendingFollowUp = true;
						if (this.pendingFollowUpReason !== "manual" && this.pendingFollowUpReason !== "edit") {
							this.pendingFollowUpReason = "realtime";
						}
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
				onStateChange: (state) => {
					if (this.pluginUnloaded) return;
					const prevState = this.realtimeState;
					if (prevState === state) return;
					this.realtimeState = state;
					if (state === "connected") {
						this.appendLog(
							"info",
							tr("[实时通道] WebSocket 已连接，监听云端变更通知。", "[Realtime] WebSocket connected; listening for cloud changes."),
						);
					} else if (prevState === "connected") {
						this.appendLog(
							"warn",
							tr("[实时通道] WebSocket 连接断开，准备重连...", "[Realtime] WebSocket disconnected; reconnecting..."),
						);
					}
					this.notifyStatusListeners();
				},
				onLog: (msg) => {
					this.appendLog("warn", msg);
				},
			});
		}

		this.realtime.connect();
	}

	private createApiClient(): CloudSyncApiClient {
		return new CloudSyncApiClient(
			this.settings.serverUrl,
			this.settings.syncToken,
			this.settings.deviceId,
		);
	}

	async listFileRevisions(path: string): Promise<RevisionInfo[]> {
		return this.createApiClient().listRevisions(path);
	}

	async getRevisionText(path: string, version: number): Promise<string | null> {
		return this.createApiClient().getRevisionText(path, version);
	}

	async restoreFileRevision(path: string, version: number): Promise<void> {
		await this.createApiClient().restoreRevision(path, version);
		if (this.pluginUnloaded) return;
		this.appendLog(
			"info",
			tr(
				`已请求恢复云端历史版本：${path} -> v${version}`,
				`Requested cloud revision restore: ${path} -> v${version}`,
			),
		);
		await this.triggerSync(false, "edit");
	}

	getCachedQuota(): R2UsageInfo | null {
		return this.lastQuota;
	}

	isQuotaLimitReached(quota: R2UsageInfo | null = this.lastQuota): boolean {
		const threshold = this.settings.quotaStopPercent ?? 0;
		return threshold > 0 && quota !== null && quota.usedPercent >= threshold;
	}

	async refreshR2Usage(forceRefresh = false, notify = false): Promise<R2UsageInfo | null> {
		if (this.pluginUnloaded) return null;
		if (!this.isConfigured()) {
			if (notify) {
				new Notice(
					tr("请先配置服务器地址与 Sync token。", "Configure Server URL and Sync token first."),
					4000,
				);
			}
			return null;
		}
		if (this.quotaInFlight) {
			return this.quotaInFlight;
		}
		this.quotaInFlight = (async () => {
			try {
				const quota = await this.createApiClient().getR2Usage(forceRefresh);
				if (this.pluginUnloaded) return null;
				this.lastQuota = quota;
				await this.savePluginData();
				this.notifyStatusListeners();
				if (notify && !this.pluginUnloaded) {
					const src =
						quota.source === "cloudflare-api"
							? tr("官方", "CF metrics")
							: tr("估算", "estimate");
					new Notice(
						tr(
							`R2 已用 ${formatQuotaBytes(quota.usedBytes)} / ${formatQuotaBytes(quota.freeQuotaBytes)}（${quota.usedPercent.toFixed(1)}% · ${src}）`,
							`R2 usage: ${formatQuotaBytes(quota.usedBytes)} / ${formatQuotaBytes(quota.freeQuotaBytes)} (${quota.usedPercent.toFixed(1)}% · ${src})`,
						),
						5000,
					);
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
			}
		})();
		return this.quotaInFlight;
	}

	async maybeRefreshQuotaOnSettingsOpen(): Promise<void> {
		if (this.pluginUnloaded || !this.isConfigured()) return;
		if (!validateServerUrl(this.settings.serverUrl).ok) return;
		if (this.lastQuota && Date.now() - this.lastQuota.checkedAt < 5 * 60_000) return;
		await this.refreshR2Usage(false, false);
	}

	syncQuotaPolicyToServer(): void {
		if (this.pluginUnloaded || !this.isConfigured()) return;
		if (this.quotaPolicyTimer !== null) {
			window.clearTimeout(this.quotaPolicyTimer);
		}
		this.quotaPolicyTimer = window.setTimeout(() => {
			this.quotaPolicyTimer = null;
			if (this.pluginUnloaded) return;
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

	private flashStatusBarQuotaReminder(): void {
		if (this.pluginUnloaded || !this.statusBarEl || !this.lastQuota) return;
		this.statusBarReminderUntil = Date.now() + 8000;
		if (this.statusBarReminderTimer !== null) {
			window.clearTimeout(this.statusBarReminderTimer);
		}
		this.statusBarReminderTimer = window.setTimeout(() => {
			this.statusBarReminderTimer = null;
			this.statusBarReminderUntil = 0;
			if (!this.pluginUnloaded) {
				this.refreshStatusBar();
			}
		}, 8200);
	}

	private setStatusBarIcon(name: string, spinning = false): void {
		if (!this.statusBarIconEl) return;
		if (this.lastStatusBarIcon !== name) {
			this.statusBarIconEl.empty();
			setIcon(this.statusBarIconEl, name);
			this.lastStatusBarIcon = name;
		}
		this.statusBarIconEl.toggleClass("is-spinning", spinning);
	}

	refreshStatusBar(): void {
		if (this.pluginUnloaded || !this.statusBarEl || !this.statusBarIconEl || !this.statusBarTextEl) return;
		const snap = this.snapshot;
		const trackedCount = Object.keys(this.syncState.syncedFiles).length;

		if (snap.status === "syncing") {
			this.setStatusBarIcon("refresh-cw", true);
			this.statusBarTextEl.setText(tr("同步中...", "Syncing..."));

			const phaseText = formatPhaseLabel(snap.phase);
			const countText = snap.total > 0 ? ` (${snap.current}/${snap.total})` : "";
			const chunkText = snap.chunkTotal
				? tr(
						` · 分片 ${snap.chunkCurrent ?? 0}/${snap.chunkTotal}`,
						` · chunk ${snap.chunkCurrent ?? 0}/${snap.chunkTotal}`,
					)
				: "";
			this.statusBarEl.setAttribute(
				"aria-label",
				tr(`正在${phaseText}${countText}${chunkText}`, `${phaseText}${countText}${chunkText}`),
			);
			return;
		}

		if (snap.status === "error" || snap.status === "partial_error") {
			this.setStatusBarIcon("alert-triangle", false);
			this.statusBarTextEl.setText(tr("同步异常", "Sync error"));
			this.statusBarEl.setAttribute(
				"aria-label",
				snap.lastError ||
					tr(
						`存在 ${snap.lastStats?.errors.length ?? 0} 个文件同步失败，点击查看详情`,
						`${snap.lastStats?.errors.length ?? 0} file(s) failed to sync; click for details`,
					),
			);
			return;
		}

		if (this.settings.autoSyncPaused) {
			this.setStatusBarIcon("pause", false);
			this.statusBarTextEl.setText(tr("已暂停", "Paused"));
			this.statusBarEl.setAttribute(
				"aria-label",
				tr(
					`自动同步已暂停 | 已追踪 ${trackedCount} 个文件（点击立即手动同步）`,
					`Auto-sync paused | ${trackedCount} tracked files (click to sync now)`,
				),
			);
			return;
		}

		if (this.isQuotaLimitReached(this.lastQuota) && this.lastQuota) {
			this.setStatusBarIcon("alert-triangle", false);
			this.statusBarTextEl.setText(
				tr(
					`R2 额度上限 (${this.lastQuota.usedPercent.toFixed(0)}%)`,
					`R2 quota (${this.lastQuota.usedPercent.toFixed(0)}%)`,
				),
			);
			this.statusBarEl.setAttribute(
				"aria-label",
				tr(
					`R2 已用 ${formatQuotaBytes(this.lastQuota.usedBytes)} / ${formatQuotaBytes(this.lastQuota.freeQuotaBytes)}，已达到暂停上限 ${this.settings.quotaStopPercent}%`,
					`R2 usage ${formatQuotaBytes(this.lastQuota.usedBytes)} / ${formatQuotaBytes(this.lastQuota.freeQuotaBytes)}, reached ${this.settings.quotaStopPercent}% limit`,
				),
			);
			return;
		}

		if (snap.lastSyncAt) {
			const s = snap.lastStats;
			const rtSuffix = this.settings.realtimeSyncEnabled
				? tr(
						` | 实时推送: ${this.realtimeState === "connected" ? "已连接" : this.realtimeState === "connecting" ? "连接中" : "未连接"}`,
						` | Realtime: ${this.realtimeState === "connected" ? "connected" : this.realtimeState === "connecting" ? "connecting" : "disconnected"}`,
					)
				: "";
			const quotaSuffix = this.lastQuota
				? ` | R2: ${formatQuotaBytes(this.lastQuota.usedBytes)}/${formatQuotaBytes(this.lastQuota.freeQuotaBytes)} (${this.lastQuota.usedPercent.toFixed(1)}%)`
				: "";
			this.setStatusBarIcon("cloud", false);
			if (Date.now() < this.statusBarReminderUntil && this.lastQuota) {
				this.statusBarTextEl.setText(
					tr(
						`已同步 · R2 ${this.lastQuota.usedPercent.toFixed(1)}%`,
						`Synced · R2 ${this.lastQuota.usedPercent.toFixed(1)}%`,
					),
				);
			} else {
				this.statusBarTextEl.setText(
					tr(`已同步 · ${formatClock(snap.lastSyncAt)}`, `Synced · ${formatClock(snap.lastSyncAt)}`),
				);
			}
			const detail = s
				? tr(
						`已追踪 ${trackedCount} 个文件 | 上次同步：拉取 ${s.pulled}，上传 ${s.pushed}，移动 ${s.moved ?? 0}，合并 ${s.merged ?? 0}，删除 ${s.deletedLocal + s.deletedRemote}，跳过大文件 ${s.skippedTooLarge}，游标 seq=${s.latestSeq}${rtSuffix}${quotaSuffix}（点击立即同步）`,
						`${trackedCount} tracked | Last: pulled ${s.pulled}, pushed ${s.pushed}, moved ${s.moved ?? 0}, merged ${s.merged ?? 0}, deleted ${s.deletedLocal + s.deletedRemote}, skipped ${s.skippedTooLarge}, seq=${s.latestSeq}${rtSuffix}${quotaSuffix} (click to sync)`,
					)
				: tr(
						`已追踪 ${trackedCount} 个文件${rtSuffix}${quotaSuffix}（点击立即同步）`,
						`${trackedCount} tracked${rtSuffix}${quotaSuffix} (click to sync)`,
					);
			this.statusBarEl.setAttribute("aria-label", detail);
			return;
		}

		this.setStatusBarIcon("cloud", false);
		this.statusBarTextEl.setText(tr("云同步", "R2 Sync"));
		this.statusBarEl.setAttribute("aria-label", tr("点击立即同步", "Click to sync now"));
	}

	private isConfigured(): boolean {
		return Boolean(this.settings.serverUrl && this.settings.syncToken);
	}

	private getIgnoredPaths(): string[] {
		return this.settings.ignoredPathsText
			.split(/\r?\n/)
			.map((l) => l.trim())
			.filter(Boolean);
	}

	private async loadPluginData(): Promise<void> {
		const raw = (await this.loadData()) as Partial<PersistedPluginData> | null;
		const loadedSettings = raw?.settings;
		const sanitizedDevice = sanitizeDeviceId(loadedSettings?.deviceId, "");
		const rawLang = loadedSettings?.language;
		const language: PluginLanguage =
			rawLang === "en" || rawLang === "zh" || rawLang === "auto" ? rawLang : "auto";
		setLocale(language);
		this.settings = {
			...DEFAULT_SETTINGS,
			...(loadedSettings ?? {}),
			language,
			serverUrl: typeof loadedSettings?.serverUrl === "string" ? loadedSettings.serverUrl.trim() : "",
			syncToken: typeof loadedSettings?.syncToken === "string" ? loadedSettings.syncToken.trim() : "",
			deviceId: sanitizedDevice || generateDeviceId(),
			syncOnEditDebounceSeconds:
				parseBoundedInt(
					String(loadedSettings?.syncOnEditDebounceSeconds ?? DEFAULT_SETTINGS.syncOnEditDebounceSeconds),
					DEFAULT_SETTINGS.syncOnEditDebounceSeconds,
					0,
					60,
				) ?? DEFAULT_SETTINGS.syncOnEditDebounceSeconds,
			autoSyncIntervalMinutes:
				parseBoundedInt(
					String(loadedSettings?.autoSyncIntervalMinutes ?? DEFAULT_SETTINGS.autoSyncIntervalMinutes),
					DEFAULT_SETTINGS.autoSyncIntervalMinutes,
					0,
					120,
				) ?? DEFAULT_SETTINGS.autoSyncIntervalMinutes,
			maxFileSizeMB:
				parseBoundedInt(
					String(loadedSettings?.maxFileSizeMB ?? DEFAULT_SETTINGS.maxFileSizeMB),
					DEFAULT_SETTINGS.maxFileSizeMB,
					0,
					500,
				) ?? DEFAULT_SETTINGS.maxFileSizeMB,
			quotaGb: (() => {
				const parsed =
					parseBoundedNumber(
						String(loadedSettings?.quotaGb ?? DEFAULT_SETTINGS.quotaGb),
						DEFAULT_SETTINGS.quotaGb,
						0,
						10000,
						2,
					) ?? DEFAULT_SETTINGS.quotaGb;
				return parsed > 0 && parsed < 0.1 ? 0.1 : parsed;
			})(),
			quotaStopPercent:
				parseBoundedInt(
					String(loadedSettings?.quotaStopPercent ?? DEFAULT_SETTINGS.quotaStopPercent),
					DEFAULT_SETTINGS.quotaStopPercent,
					0,
					100,
				) ?? DEFAULT_SETTINGS.quotaStopPercent,
			ignoredPathsText:
				typeof loadedSettings?.ignoredPathsText === "string"
					? loadedSettings.ignoredPathsText
					: DEFAULT_SETTINGS.ignoredPathsText,
		};
		this.syncState = {
			lastSeq: raw?.syncState?.lastSeq ?? 0,
			syncedFiles: { ...(raw?.syncState?.syncedFiles ?? {}) },
		};
		this.snapshot.lastSyncAt = raw?.lastSyncAt ?? null;
		this.snapshot.lastStats = raw?.lastStats ?? null;
		this.snapshot.lastChangeAt = raw?.lastChangeAt ?? null;
		this.snapshot.lastChangeStats = raw?.lastChangeStats ?? null;
		this.snapshot.lastError = raw?.lastError ?? null;
		this.lastQuota = raw?.lastQuota ?? null;
		const rawLogs = (raw as { logs?: unknown } | null | undefined)?.logs;
		if (Array.isArray(rawLogs)) {
			const restored: SyncLogEntry[] = [];
			for (const entry of rawLogs) {
				if (!entry || typeof entry !== "object") continue;
				const rec = entry as Partial<SyncLogEntry>;
				if (typeof rec.time !== "number" || !Number.isFinite(rec.time)) continue;
				if (typeof rec.message !== "string") continue;
				const msg = rec.message.trim();
				if (!msg) continue;
				const level: SyncLogEntry["level"] =
					rec.level === "error" || rec.level === "warn" ? rec.level : "info";
				restored.push({
					time: rec.time,
					level,
					message: msg.length > 500 ? `${msg.slice(0, 499)}…` : msg,
				});
			}
			this.snapshot.logs = restored.slice(-MAX_LOG_ENTRIES);
		}
		if (this.snapshot.lastError) {
			this.snapshot.status = "error";
		} else if (this.snapshot.lastStats && this.snapshot.lastStats.errors.length > 0) {
			this.snapshot.status = "partial_error";
		} else if (this.snapshot.lastSyncAt) {
			this.snapshot.status = "success";
		}
	}

	async savePluginData(): Promise<void> {
		if (this.pluginUnloaded) return;
		if (this.logSaveTimer !== null) {
			window.clearTimeout(this.logSaveTimer);
			this.logSaveTimer = null;
		}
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
	}

	async resetSyncCursor(): Promise<void> {
		if (this.pluginUnloaded) return;
		this.syncState = { lastSeq: 0, syncedFiles: {} };
		this.snapshot.lastError = null;
		this.snapshot.lastStats = null;
		this.snapshot.lastChangeAt = null;
		this.snapshot.lastChangeStats = null;
		this.snapshot.status = "idle";
		this.appendLog(
			"info",
			tr("已重置本地同步游标，下次同步将全量比对。", "Local sync cursor reset; next sync will reconcile all files."),
		);
		await this.savePluginData();
		this.notifyStatusListeners();
	}

	private clearPeriodicSyncTimer(): void {
		if (this.intervalId !== null) {
			window.clearInterval(this.intervalId);
			this.intervalId = null;
		}
	}

	restartPeriodicSync(): void {
		this.clearPeriodicSyncTimer();
		if (this.pluginUnloaded || this.settings.autoSyncPaused) return;
		const minutes = this.settings.autoSyncIntervalMinutes;
		if (minutes > 0) {
			this.intervalId = window.setInterval(() => {
				if (!this.pluginUnloaded && !this.settings.autoSyncPaused && this.isConfigured()) {
					void this.triggerSync(false, "auto");
				}
			}, minutes * 60 * 1000);
		}
	}

	private scheduleDebouncedSync(): void {
		if (this.pluginUnloaded || this.settings.autoSyncPaused || !this.isConfigured()) return;
		const delaySec = this.settings.syncOnEditDebounceSeconds;
		if (delaySec <= 0) return;

		if (this.debounceTimer !== null) {
			window.clearTimeout(this.debounceTimer);
		}
		this.debounceTimer = window.setTimeout(() => {
			this.debounceTimer = null;
			if (!this.pluginUnloaded && !this.settings.autoSyncPaused) {
				void this.triggerSync(false, "edit");
			}
		}, delaySec * 1000);
	}

	async testConnection(): Promise<void> {
		if (this.pluginUnloaded) return;
		if (!this.isConfigured()) {
			new Notice(
				tr("请先填写服务器地址和 Sync token。", "Enter Server URL and Sync token first."),
				4000,
			);
			return;
		}
		if (this.testingConnection) return;

		this.testingConnection = true;
		this.notifyStatusListeners();
		const checkingNotice = new Notice(tr("正在测试连接云端服务...", "Testing cloud connection..."), 0);

		try {
			const client = this.createApiClient();
			const res = await client.checkStatus();
			checkingNotice.hide();
			if (this.pluginUnloaded) return;
			this.appendLog(
				"info",
				tr(`连接测试成功（云端最新游标 seq=${res.latestSeq}）`, `Connection test succeeded (server seq=${res.latestSeq})`),
			);
			new Notice(
				tr(`连接成功！云端最新游标 seq=${res.latestSeq}`, `Connected! Latest server cursor seq=${res.latestSeq}`),
				5000,
			);
			void this.refreshR2Usage(false, false);
		} catch (err) {
			checkingNotice.hide();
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
		options?: { allowMassDelete?: boolean },
	): Promise<boolean> {
		if (this.pluginUnloaded) return false;
		if (!this.isConfigured()) {
			if (manual) {
				new Notice(
					tr(
						"请先在 Cloudflare R2 Sync 设置页填写服务器地址与 Sync token。",
						"Configure Server URL and Sync token in Cloudflare R2 Sync settings first.",
					),
					5000,
				);
			}
			return false;
		}

		// Check locally cached R2 quota without adding network latency before normal syncs.
		if (this.isQuotaLimitReached(this.lastQuota)) {
			if (manual) {
				await this.refreshR2Usage(true, false);
				if (this.pluginUnloaded) return false;
			}
			if (this.isQuotaLimitReached(this.lastQuota) && this.lastQuota) {
				const quotaMsg = tr(
					`R2 已用额度 ${formatQuotaBytes(this.lastQuota.usedBytes)} / ${formatQuotaBytes(this.lastQuota.freeQuotaBytes)}（${this.lastQuota.usedPercent.toFixed(1)}%），已达到停止阈值 ${this.settings.quotaStopPercent}%。`,
					`R2 usage ${formatQuotaBytes(this.lastQuota.usedBytes)} / ${formatQuotaBytes(this.lastQuota.freeQuotaBytes)} (${this.lastQuota.usedPercent.toFixed(1)}%) reached ${this.settings.quotaStopPercent}% limit.`,
				);
				this.snapshot.status = "error";
				this.snapshot.phase = "error";
				this.snapshot.lastError = quotaMsg;
				this.appendLog("error", tr(`${quotaMsg} 已停止同步。`, `${quotaMsg} Sync stopped.`));
				await this.savePluginData();
				this.notifyStatusListeners();
				if (manual && !this.pluginUnloaded) {
					new Notice(
						tr(
							`${quotaMsg}\n请清理云端文件、在设置调高上限或设为 0 后再同步。`,
							`${quotaMsg}\nDelete unused cloud files, raise the cap in settings, or set to 0.`,
						),
						9000,
					);
				}
				return false;
			}
		}

		if (this.syncing) {
			if (manual || reason === "edit" || reason === "realtime") {
				this.pendingFollowUp = true;
				if (manual) {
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

		const startedAt = Date.now();
		const syncMode: "full" | "pull-only" =
			!manual &&
			reason === "realtime" &&
			this.debounceTimer === null &&
			this.pendingRenames.size === 0
				? "pull-only"
				: "full";

		this.syncing = true;
		this.ribbonEl?.addClass("cloud-sync-spinning");
		if (manual) {
			this.snapshot.status = "syncing";
			this.appendLog("info", tr("开始手动同步...", "Starting manual sync..."));
		}
		this.snapshot.phase = "connecting";
		this.snapshot.current = 0;
		this.snapshot.total = 0;
		this.snapshot.currentPath = undefined;
		this.snapshot.chunkCurrent = undefined;
		this.snapshot.chunkTotal = undefined;
		this.snapshot.lastError = null;
		if (manual) {
			this.notifyStatusListeners();
		}

		const progressNotice = manual
			? new Notice(tr("正在连接云端同步服务...", "Connecting to cloud sync service..."), 0)
			: null;
		let lastUiUpdateAt = 0;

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
			const shouldUpdateUi =
				hasActiveWork &&
				(now - lastUiUpdateAt >= 300 ||
					ev.phase === "connecting" ||
					ev.phase === "done" ||
					ev.chunkTotal !== undefined);
			if (!shouldUpdateUi) return;

			lastUiUpdateAt = now;
			if (progressNotice) {
				const shortName = ev.currentPath ? truncateLabel(basenameOf(ev.currentPath), 28) : "";
				const filePart = shortName ? tr(`\n当前：${shortName}`, `\nFile: ${shortName}`) : "";
				const countPart = ev.total > 0 ? ` (${ev.current}/${ev.total})` : "";
				const chunkPart = ev.chunkTotal
					? tr(`\n分片：${ev.chunkCurrent ?? 0}/${ev.chunkTotal}`, `\nChunk: ${ev.chunkCurrent ?? 0}/${ev.chunkTotal}`)
					: "";
				progressNotice.setMessage(
					`${formatPhaseLabel(ev.phase)}${countPart}${filePart}${chunkPart}`,
				);
			}
			this.notifyStatusListeners();
		};

		try {
			const client = this.createApiClient();
			const vaultIO = createObsidianVaultIO(this.app.vault, this.writeTracker);
			const engine = new SyncEngine(vaultIO, client, {
				deviceId: this.settings.deviceId,
				ignoredPaths: this.getIgnoredPaths(),
				configDir: this.app.vault.configDir,
				pendingRenames: new Map(this.pendingRenames),
				allowMassDelete: options?.allowMassDelete,
				maxFileSizeBytes: (this.settings.maxFileSizeMB ?? 200) * 1024 * 1024,
				mode: syncMode,
				isAborted: () => this.pluginUnloaded,
				onProgress: async (partialState) => {
					if (this.pluginUnloaded) return;
					this.syncState = partialState;
					await this.savePluginData();
				},
				onStatus: updateProgress,
				onLog: (msg) => {
					if (this.pluginUnloaded) return;
					const lower = msg.toLowerCase();
					const level: SyncLogEntry["level"] =
						msg.includes("失败") || lower.includes("failed") || lower.includes("error")
							? "error"
							: msg.startsWith("⚠")
								? "warn"
								: "info";
					this.appendLog(level, msg);
				},
			});

			const { nextState, stats } = await engine.runSync(this.syncState);
			if (this.pluginUnloaded) {
				progressNotice?.hide();
				return false;
			}
			this.syncState = nextState;
			for (const [fromPath, toPath] of this.pendingRenames.entries()) {
				if (!nextState.syncedFiles[fromPath] || nextState.syncedFiles[toPath]) {
					this.pendingRenames.delete(fromPath);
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
				stats.skippedTooLarge > 0;

			this.snapshot.lastSyncAt = Date.now();
			this.snapshot.lastStats = stats;
			if (hasNotableEvent) {
				this.snapshot.lastChangeAt = this.snapshot.lastSyncAt;
				this.snapshot.lastChangeStats = stats;
			}
			this.snapshot.lastError = null;
			this.snapshot.phase = "done";
			this.snapshot.currentPath = undefined;
			this.snapshot.chunkCurrent = undefined;
			this.snapshot.chunkTotal = undefined;
			this.snapshot.status = stats.errors.length > 0 ? "partial_error" : "success";

			progressNotice?.hide();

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
				this.flashStatusBarQuotaReminder();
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
				this.appendLog(
					"info",
					tr(
						`实时拉取完成（${durationText}）：${summaryText}${sampleNote}，游标 seq=${stats.latestSeq}`,
						`Realtime pull complete (${durationText}): ${summaryText}${sampleNote}, seq=${stats.latestSeq}`,
					),
				);
			} else if (hasNotableEvent) {
				this.appendLog(
					"info",
					tr(
						`自动同步完成（${durationText}）：${summaryText}${sampleNote}，游标 seq=${stats.latestSeq}`,
						`Auto-sync complete (${durationText}): ${summaryText}${sampleNote}, seq=${stats.latestSeq}`,
					),
				);
			}

			await this.savePluginData();
			if (this.pluginUnloaded) {
				return false;
			}

			void this.maybeRefreshQuotaAfterSync(hasChanges);
			return true;
		} catch (err) {
			progressNotice?.hide();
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
				this.pendingFollowUpReason = "edit";
				this.settings.autoSyncPaused = true;
				this.restartPeriodicSync();
				this.refreshRealtimeConnection();
				await this.savePluginData();
				if (!this.pluginUnloaded) {
					new MassDeleteConfirmModal(this.app, this, err).open();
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
			this.syncing = false;
			this.lastSyncFinishedAt = Date.now();
			if (!this.pluginUnloaded) {
				this.ribbonEl?.removeClass("cloud-sync-spinning");
				this.notifyStatusListeners();
				if (this.pendingFollowUp) {
					const followReason = this.pendingFollowUpReason;
					this.pendingFollowUp = false;
					this.pendingFollowUpReason = "edit";
					void this.triggerSync(followReason === "manual", followReason);
				}
			}
		}
	}
}
