import { apiVersion, Notice, Platform, Plugin, setIcon, TAbstractFile, TFile } from "obsidian";
import { CloudSyncApiClient, type R2UsageInfo } from "./api-client";
import {
	basenameOf,
	formatClock,
	formatDurationMs,
	formatLargeTransferParts,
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
import {
	MassDeleteGuardError,
	normalizeVaultRelPath,
	type RevisionInfo,
	shouldIgnorePath,
	SyncEngine,
	type SyncProgressEvent,
	type SyncState,
	type SyncStats,
	type SyncTransferEvent,
} from "./sync-engine";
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
const REALTIME_DISCONNECT_LOG_DELAY_MS = 10_000;
const REALTIME_DISCONNECT_BURST_WINDOW_MS = 5 * 60_000;
const REALTIME_DISCONNECT_BURST_THRESHOLD = 3;
const BLOCKED_QUOTA_REFRESH_MS = 60_000;
const LARGE_TRANSFER_SHOW_DELAY_MS = 400;
const LARGE_TRANSFER_HIDE_CLEANUP_MS = 250;

interface ActiveLargeTransfer {
	direction: "upload" | "download";
	path: string;
	sizeBytes: number;
	chunkCurrent?: number;
	chunkTotal?: number;
}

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
	private checkingUpdate = false;
	private updatingPlugin = false;
	private latestUpdateInfo: PluginUpdateReleaseInfo | null = null;
	private lastUpdateError: string | null = null;
	private lastUpdateCheckedAt: number | null = null;
	private pendingFollowUp = false;
	private pendingFollowUpReason: "manual" | "edit" | "realtime" | "auto" | null = null;
	private pendingFollowUpQuiet = false;
	private pendingForcePullPaths = new Map<string, number>();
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
	private realtimeRefreshTimer: number | null = null;
	private realtimeDisconnectLogTimer: number | null = null;
	private realtimeDisconnectLogged = false;
	private realtimeConnectFailureLogged = false;
	private recentRealtimeDisconnects: number[] = [];
	private lastQuota: R2UsageInfo | null = null;
	private quotaInFlight: Promise<R2UsageInfo | null> | null = null;
	private statusBarReminderUntil = 0;
	private statusBarReminderTimer: number | null = null;
	private quotaPolicyTimer: number | null = null;
	private transferPillEl: HTMLElement | null = null;
	private transferPillBtnEl: HTMLButtonElement | null = null;
	private transferPillDirEl: HTMLElement | null = null;
	private transferPillNameEl: HTMLElement | null = null;
	private transferPillMetaEl: HTMLElement | null = null;
	private activeLargeTransfers = new Map<string, ActiveLargeTransfer>();
	private largeTransferShowTimer: number | null = null;
	private largeTransferHideTimer: number | null = null;
	private largeTransferVisible = false;
	private saveQueue: Promise<void> = Promise.resolve();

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

		this.addCommand({
			id: "check-for-updates",
			name: tr("检查插件更新", "Check for plugin updates"),
			callback: () => {
				void this.checkForUpdates(true);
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
			this.realtime?.reconnectNow(true);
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
		if (this.realtimeRefreshTimer !== null) {
			window.clearTimeout(this.realtimeRefreshTimer);
			this.realtimeRefreshTimer = null;
		}
		if (this.realtimeDisconnectLogTimer !== null) {
			window.clearTimeout(this.realtimeDisconnectLogTimer);
			this.realtimeDisconnectLogTimer = null;
		}
		this.destroyLargeTransferIndicator();
		this.pendingFollowUp = false;
		this.pendingFollowUpReason = null;
		this.pendingFollowUpQuiet = false;
		this.pendingForcePullPaths.clear();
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

	async checkForUpdates(notify = true): Promise<PluginUpdateReleaseInfo | null> {
		if (this.pluginUnloaded || this.checkingUpdate || this.updatingPlugin) {
			return this.latestUpdateInfo;
		}
		this.checkingUpdate = true;
		this.lastUpdateError = null;
		this.notifyStatusListeners();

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
			if (notify) {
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
			}
			return info;
		} catch (err) {
			if (this.pluginUnloaded) return null;
			const msg = err instanceof Error ? err.message : String(err);
			this.lastUpdateError = msg;
			this.lastUpdateCheckedAt = Date.now();
			this.appendLog("warn", tr(`检查插件更新失败：${msg}`, `Plugin update check failed: ${msg}`));
			if (notify) {
				new Notice(msg, 7000);
			}
			return null;
		} finally {
			this.checkingUpdate = false;
			if (!this.pluginUnloaded) {
				this.notifyStatusListeners();
			}
		}
	}

	async installLatestUpdate(): Promise<boolean> {
		if (this.pluginUnloaded || this.updatingPlugin) return false;
		if (this.syncing) {
			new Notice(
				tr("请等待当前同步完成后再更新插件。", "Please wait for the current sync to finish before updating."),
				4000,
			);
			return false;
		}

		let release = this.latestUpdateInfo;
		if (!release) {
			release = await this.checkForUpdates(false);
		}
		if (!release || this.pluginUnloaded) {
			if (this.lastUpdateError) {
				new Notice(this.lastUpdateError, 7000);
			}
			return false;
		}
		if (this.syncing) {
			new Notice(
				tr("请等待当前同步完成后再更新插件。", "Please wait for the current sync to finish before updating."),
				4000,
			);
			return false;
		}

		this.updatingPlugin = true;
		this.lastUpdateError = null;
		this.notifyStatusListeners();

		let reloadPending = false;
		const progressNotice = new Notice(
			tr(
				`正在从 GitHub 下载 v${release.latestVersion}...`,
				`Downloading v${release.latestVersion} from GitHub...`,
			),
			0,
		);

		try {
			const pluginDir =
				this.manifest.dir || `${this.app.vault.configDir}/plugins/${this.manifest.id}`;
			const result = await installPluginUpdate(release, {
				pluginId: this.manifest.id,
				pluginDir,
				appVersion: apiVersion,
				adapter: this.app.vault.adapter,
			});
			progressNotice.hide();
			if (this.pluginUnloaded) return false;

			this.appendLog(
				"info",
				tr(
					`插件已下载并安装 v${result.installedVersion}，准备重载...`,
					`Installed plugin update v${result.installedVersion}; reloading...`,
				),
			);
			await this.savePluginData();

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
				window.setTimeout(() => {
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
									`已下载 v${result.installedVersion}，自动重载失败，请重启 Obsidian 生效。`,
									`Downloaded v${result.installedVersion}; auto-reload failed, please restart Obsidian.`,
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
			progressNotice.hide();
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

	private queueFollowUpSync(reason: "manual" | "edit" | "realtime", quiet = false): void {
		const wasPending = this.pendingFollowUp;
		this.pendingFollowUp = true;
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
		const urlCheck = validateServerUrl(this.settings.serverUrl);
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
					const actionLabel =
						event.action === "delete"
							? tr("删除", "deleted")
							: event.action === "move"
								? tr("移动", "moved")
								: event.action === "restore"
									? tr("恢复版本", "restored")
									: tr("更新", "updated");
					if (this.syncing) {
						this.queueFollowUpSync("realtime");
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
								tr("[实时通道] WebSocket 已连接，监听云端变更通知。", "[Realtime] WebSocket connected; listening for cloud changes."),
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
						meta.code !== 4001 &&
						meta.code !== 4002 &&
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
			this.realtime.reconnectNow(true);
		} else {
			this.realtime.connect();
		}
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

	async restoreFileRevision(path: string, version: number): Promise<boolean> {
		if (this.syncing || this.updatingPlugin) {
			throw new Error(
				this.updatingPlugin
					? tr("正在更新插件，请稍后再恢复历史版本。", "Plugin update in progress; wait for it to finish before restoring a revision.")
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
		const ok = await this.triggerSync(false, "edit", {
			forcePullPaths: new Set([normalizedPath]),
		});
		// If an intervening sync already pulled restoredSeq cleanly under pendingForcePullPaths, treat as synced.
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

	private ensureTransferPillElement(): boolean {
		if (
			this.transferPillEl &&
			this.transferPillEl.isConnected &&
			this.transferPillEl.ownerDocument === activeDocument
		) {
			return false;
		}
		this.transferPillEl?.remove();
		const pill = activeDocument.body.createDiv({
			cls: "cloud-sync-transfer-pill",
			attr: {
				role: "status",
				"aria-live": "polite",
			},
		});
		const btn = pill.createEl("button", {
			cls: "cloud-sync-transfer-pill-btn",
			attr: {
				type: "button",
				"aria-label": tr(
					"大文件传输中，点击查看同步详情",
					"Large file transferring, click to view sync status",
				),
			},
		});
		btn.disabled = true;
		const iconEl = btn.createSpan({ cls: "cloud-sync-transfer-pill-icon is-spinning" });
		setIcon(iconEl, "refresh-cw");
		this.transferPillDirEl = btn.createSpan({ cls: "cloud-sync-transfer-pill-dir" });
		this.transferPillNameEl = btn.createSpan({ cls: "cloud-sync-transfer-pill-name" });
		this.transferPillMetaEl = btn.createSpan({ cls: "cloud-sync-transfer-pill-meta" });
		btn.addEventListener("click", () => {
			if (!this.pluginUnloaded) {
				new SyncStatusModal(this.app, this).open();
			}
		});
		this.transferPillEl = pill;
		this.transferPillBtnEl = btn;
		return true;
	}

	private renderLargeTransferPill(): void {
		if (this.pluginUnloaded) return;
		const firstEntry = this.activeLargeTransfers.values().next().value;
		if (!firstEntry) {
			this.hideLargeTransferIndicator();
			return;
		}
		const created = this.ensureTransferPillElement();
		if (this.largeTransferHideTimer !== null) {
			window.clearTimeout(this.largeTransferHideTimer);
			this.largeTransferHideTimer = null;
		}
		const parts = formatLargeTransferParts({
			direction: firstEntry.direction,
			path: firstEntry.path,
			sizeBytes: firstEntry.sizeBytes,
			chunkCurrent: firstEntry.chunkCurrent,
			chunkTotal: firstEntry.chunkTotal,
			extraCount: Math.max(0, this.activeLargeTransfers.size - 1),
		});
		this.transferPillDirEl?.setText(parts.arrow);
		this.transferPillNameEl?.setText(parts.name);
		this.transferPillMetaEl?.setText(parts.meta);
		if (this.transferPillBtnEl) {
			this.transferPillBtnEl.disabled = false;
			this.transferPillBtnEl.setAttribute(
				"aria-label",
				tr(
					`大文件传输中：${parts.name} ${parts.meta}，点击查看同步详情`,
					`Transferring ${parts.name} ${parts.meta}, click to view sync status`,
				),
			);
		}
		if (created && this.transferPillEl) {
			// Force layout reflow so the initial opacity/transform fade-in transition plays smoothly
			void this.transferPillEl.offsetWidth;
		}
		this.transferPillEl?.toggleClass("is-visible", true);
		this.largeTransferVisible = true;
	}

	private handleLargeTransferEvent(ev: SyncTransferEvent, manual: boolean): void {
		if (this.pluginUnloaded || manual) return;
		const thresholdMB = this.settings.largeTransferNoticeMB ?? 0;
		const thresholdBytes = thresholdMB > 0 ? Math.round(thresholdMB * 1024 * 1024) : 0;
		const key = `${ev.direction}:${ev.path}`;

		if (ev.state === "end") {
			if (!this.activeLargeTransfers.delete(key)) return;
			if (this.activeLargeTransfers.size > 0) {
				if (this.largeTransferVisible) {
					this.renderLargeTransferPill();
				}
			} else {
				this.hideLargeTransferIndicator();
			}
			return;
		}

		if (thresholdBytes <= 0 || ev.sizeBytes < thresholdBytes) {
			return;
		}

		const existing = this.activeLargeTransfers.get(key);
		if (ev.state === "start" || !existing) {
			this.activeLargeTransfers.set(key, {
				direction: ev.direction,
				path: ev.path,
				sizeBytes: ev.sizeBytes,
				chunkCurrent: ev.chunkCurrent,
				chunkTotal: ev.chunkTotal,
			});
		} else {
			existing.chunkCurrent = ev.chunkCurrent;
			existing.chunkTotal = ev.chunkTotal;
		}

		if (this.largeTransferVisible) {
			this.renderLargeTransferPill();
		} else if (this.largeTransferShowTimer === null) {
			this.largeTransferShowTimer = window.setTimeout(() => {
				this.largeTransferShowTimer = null;
				if (!this.pluginUnloaded && this.activeLargeTransfers.size > 0) {
					this.renderLargeTransferPill();
				}
			}, LARGE_TRANSFER_SHOW_DELAY_MS);
		}
	}

	refreshLargeTransferThreshold(): void {
		const thresholdMB = this.settings.largeTransferNoticeMB ?? 0;
		const thresholdBytes = thresholdMB > 0 ? Math.round(thresholdMB * 1024 * 1024) : 0;
		if (thresholdBytes <= 0) {
			this.hideLargeTransferIndicator();
			return;
		}
		for (const [key, entry] of this.activeLargeTransfers.entries()) {
			if (entry.sizeBytes < thresholdBytes) {
				this.activeLargeTransfers.delete(key);
			}
		}
		if (this.activeLargeTransfers.size === 0) {
			this.hideLargeTransferIndicator();
		} else if (this.largeTransferVisible) {
			this.renderLargeTransferPill();
		}
	}

	hideLargeTransferIndicator(): void {
		this.activeLargeTransfers.clear();
		if (this.largeTransferShowTimer !== null) {
			window.clearTimeout(this.largeTransferShowTimer);
			this.largeTransferShowTimer = null;
		}
		this.largeTransferVisible = false;
		if (this.transferPillBtnEl) {
			this.transferPillBtnEl.disabled = true;
		}
		if (this.transferPillEl) {
			this.transferPillEl.toggleClass("is-visible", false);
			if (this.largeTransferHideTimer !== null) {
				window.clearTimeout(this.largeTransferHideTimer);
			}
			this.largeTransferHideTimer = window.setTimeout(() => {
				this.largeTransferHideTimer = null;
				if (!this.largeTransferVisible) {
					this.transferPillEl?.remove();
					this.transferPillEl = null;
					this.transferPillBtnEl = null;
					this.transferPillDirEl = null;
					this.transferPillNameEl = null;
					this.transferPillMetaEl = null;
				}
			}, LARGE_TRANSFER_HIDE_CLEANUP_MS);
		}
	}

	private destroyLargeTransferIndicator(): void {
		this.activeLargeTransfers.clear();
		if (this.largeTransferShowTimer !== null) {
			window.clearTimeout(this.largeTransferShowTimer);
			this.largeTransferShowTimer = null;
		}
		if (this.largeTransferHideTimer !== null) {
			window.clearTimeout(this.largeTransferHideTimer);
			this.largeTransferHideTimer = null;
		}
		this.largeTransferVisible = false;
		this.transferPillEl?.remove();
		this.transferPillEl = null;
		this.transferPillBtnEl = null;
		this.transferPillDirEl = null;
		this.transferPillNameEl = null;
		this.transferPillMetaEl = null;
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
		this.settings = sanitizeLoadedSettings(raw?.settings, generateDeviceId);
		setLocale(this.settings.language);
		const rawSeq = raw?.syncState?.lastSeq;
		this.syncState = {
			lastSeq: typeof rawSeq === "number" && Number.isInteger(rawSeq) && rawSeq >= 0 ? rawSeq : 0,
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
		const run = async () => {
			if (this.pluginUnloaded) return;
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
		};
		const queued = this.saveQueue.then(run, run);
		this.saveQueue = queued.catch(() => {});
		return queued;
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
			if (this.settings.realtimeSyncEnabled && !this.settings.autoSyncPaused) {
				this.refreshRealtimeConnection(true);
			}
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
						"请先在 Cloudflare R2 Sync 设置页填写服务器地址与 Sync token。",
						"Configure Server URL and Sync token in Cloudflare R2 Sync settings first.",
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

		const startedAt = Date.now();
		const prevLastSeq = this.syncState.lastSeq;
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
			// Check locally cached R2 quota; when blocked, refresh on manual sync or after cooldown so remote cleanup unblocks auto-sync,
			// and still allow pulls & remote deletions so users can free space locally.
			let uploadsBlocked = this.isQuotaLimitReached(this.lastQuota);
			if (
				uploadsBlocked &&
				(manual || !this.lastQuota || Date.now() - this.lastQuota.checkedAt >= BLOCKED_QUOTA_REFRESH_MS)
			) {
				await this.refreshR2Usage(true, false);
				if (this.pluginUnloaded) {
					progressNotice?.hide();
					return false;
				}
				uploadsBlocked = this.isQuotaLimitReached(this.lastQuota);
			}

			let serverQuotaExceeded = false;
			const effectiveForcePullPaths = new Set<string>([
				...this.pendingForcePullPaths.keys(),
				...(options?.forcePullPaths ?? []),
			]);
			const client = this.createApiClient();
			const vaultIO = createObsidianVaultIO(this.app.vault, this.writeTracker);
			const engine = new SyncEngine(vaultIO, client, {
				deviceId: this.settings.deviceId,
				ignoredPaths: this.getIgnoredPaths(),
				configDir: this.app.vault.configDir,
				pendingRenames: new Map(this.pendingRenames),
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
					this.handleLargeTransferEvent(ev, manual);
				},
				onLog: (msg, level = "info") => {
					if (this.pluginUnloaded) return;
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
			const erroredPaths = new Set(stats.errors.map((e) => normalizeVaultRelPath(e.path)));
			for (const [forcePath, targetSeq] of this.pendingForcePullPaths.entries()) {
				if (nextState.lastSeq >= targetSeq && !erroredPaths.has(forcePath)) {
					this.pendingForcePullPaths.delete(forcePath);
				}
			}

			if (serverQuotaExceeded || (uploadsBlocked && (stats.deletedRemote > 0 || stats.deletedLocal > 0))) {
				await this.refreshR2Usage(true, false);
				if (this.pluginUnloaded) {
					progressNotice?.hide();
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

			progressNotice?.hide();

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

			const skipQuietPersist =
				Boolean(options?.quiet) &&
				!hasNotableEvent &&
				!prevHadError &&
				nextState.lastSeq === prevLastSeq;
			if (!skipQuietPersist) {
				await this.savePluginData();
				if (this.pluginUnloaded) {
					return false;
				}
			}

			void this.maybeRefreshQuotaAfterSync(hasChanges);
			return stats.errors.length === 0;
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
				this.pendingFollowUpReason = null;
				this.pendingFollowUpQuiet = false;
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
			this.hideLargeTransferIndicator();
			this.syncing = false;
			this.lastSyncFinishedAt = Date.now();
			if (!this.pluginUnloaded) {
				this.ribbonEl?.removeClass("cloud-sync-spinning");
				this.notifyStatusListeners();
				if (this.pendingFollowUp) {
					const followReason = this.pendingFollowUpReason ?? "edit";
					const followQuiet = this.pendingFollowUpQuiet;
					this.pendingFollowUp = false;
					this.pendingFollowUpReason = null;
					this.pendingFollowUpQuiet = false;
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
