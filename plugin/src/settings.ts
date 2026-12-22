import { App, Notice, PluginSettingTab, Setting } from "obsidian";
import {
	formatLogTimestamp,
	formatPhaseLabel,
	formatQuotaBytes,
	formatSyncSummaryParts,
	parseBoundedInt,
	parseBoundedNumber,
	sanitizeDeviceId,
	validateServerUrl,
} from "./format";
import { type PluginLanguage, setLocale, tr } from "./i18n";
import type ObsidianCloudSyncPlugin from "./main";
import { SyncStatusModal } from "./modals";

export interface CloudSyncSettings {
	language: PluginLanguage;
	serverUrl: string;
	syncToken: string;
	deviceId: string;
	syncOnStartup: boolean;
	autoSyncPaused: boolean;
	realtimeSyncEnabled: boolean;
	syncOnEditDebounceSeconds: number;
	autoSyncIntervalMinutes: number;
	largeTransferNoticeMB: number;
	maxFileSizeMB: number;
	quotaGb: number;
	quotaStopPercent: number;
	ignoredPathsText: string;
}

export function generateDeviceId(): string {
	const bytes = new Uint8Array(4);
	crypto.getRandomValues(bytes);
	const hex = Array.from(bytes)
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
	return `device-${hex}`;
}

export const DEFAULT_SETTINGS: CloudSyncSettings = {
	language: "auto",
	serverUrl: "",
	syncToken: "",
	deviceId: "",
	syncOnStartup: true,
	autoSyncPaused: false,
	realtimeSyncEnabled: true,
	syncOnEditDebounceSeconds: 4,
	autoSyncIntervalMinutes: 2,
	largeTransferNoticeMB: 2,
	maxFileSizeMB: 200,
	quotaGb: 10,
	quotaStopPercent: 95,
	ignoredPathsText: ".obsidian/\n.trash/",
};

/**
 * Build a clean CloudSyncSettings object from untrusted persisted data using an
 * explicit key whitelist so obsolete keys (e.g. legacy syncCoreConfig) are dropped
 * and boolean/numeric fields are strictly validated.
 */
export function sanitizeLoadedSettings(
	rawSettings: unknown,
	fallbackDeviceId: () => string = generateDeviceId,
): CloudSyncSettings {
	const rec =
		rawSettings && typeof rawSettings === "object"
			? (rawSettings as Record<string, unknown>)
			: {};
	const rawLang = rec.language;
	const language: PluginLanguage =
		rawLang === "en" || rawLang === "zh" || rawLang === "auto" ? rawLang : DEFAULT_SETTINGS.language;
	const rawDevice = typeof rec.deviceId === "string" ? rec.deviceId : "";
	const sanitizedDevice = sanitizeDeviceId(rawDevice, "");
	const toNumericString = (v: unknown, fallback: number): string =>
		typeof v === "number" || typeof v === "string" ? String(v) : String(fallback);
	const parsedQuotaGb =
		parseBoundedNumber(
			toNumericString(rec.quotaGb, DEFAULT_SETTINGS.quotaGb),
			DEFAULT_SETTINGS.quotaGb,
			0,
			10000,
			2,
		) ?? DEFAULT_SETTINGS.quotaGb;

	return {
		language,
		serverUrl: typeof rec.serverUrl === "string" ? rec.serverUrl.trim() : DEFAULT_SETTINGS.serverUrl,
		syncToken: typeof rec.syncToken === "string" ? rec.syncToken.trim() : DEFAULT_SETTINGS.syncToken,
		deviceId: sanitizedDevice || fallbackDeviceId(),
		syncOnStartup:
			typeof rec.syncOnStartup === "boolean" ? rec.syncOnStartup : DEFAULT_SETTINGS.syncOnStartup,
		autoSyncPaused:
			typeof rec.autoSyncPaused === "boolean" ? rec.autoSyncPaused : DEFAULT_SETTINGS.autoSyncPaused,
		realtimeSyncEnabled:
			typeof rec.realtimeSyncEnabled === "boolean"
				? rec.realtimeSyncEnabled
				: DEFAULT_SETTINGS.realtimeSyncEnabled,
		syncOnEditDebounceSeconds:
			parseBoundedInt(
				toNumericString(rec.syncOnEditDebounceSeconds, DEFAULT_SETTINGS.syncOnEditDebounceSeconds),
				DEFAULT_SETTINGS.syncOnEditDebounceSeconds,
				0,
				60,
			) ?? DEFAULT_SETTINGS.syncOnEditDebounceSeconds,
		autoSyncIntervalMinutes:
			parseBoundedInt(
				toNumericString(rec.autoSyncIntervalMinutes, DEFAULT_SETTINGS.autoSyncIntervalMinutes),
				DEFAULT_SETTINGS.autoSyncIntervalMinutes,
				0,
				120,
			) ?? DEFAULT_SETTINGS.autoSyncIntervalMinutes,
		largeTransferNoticeMB:
			parseBoundedNumber(
				toNumericString(rec.largeTransferNoticeMB, DEFAULT_SETTINGS.largeTransferNoticeMB),
				DEFAULT_SETTINGS.largeTransferNoticeMB,
				0,
				500,
				1,
			) ?? DEFAULT_SETTINGS.largeTransferNoticeMB,
		maxFileSizeMB:
			parseBoundedInt(
				toNumericString(rec.maxFileSizeMB, DEFAULT_SETTINGS.maxFileSizeMB),
				DEFAULT_SETTINGS.maxFileSizeMB,
				0,
				500,
			) ?? DEFAULT_SETTINGS.maxFileSizeMB,
		quotaGb: parsedQuotaGb > 0 && parsedQuotaGb < 0.1 ? 0.1 : parsedQuotaGb,
		quotaStopPercent:
			parseBoundedInt(
				toNumericString(rec.quotaStopPercent, DEFAULT_SETTINGS.quotaStopPercent),
				DEFAULT_SETTINGS.quotaStopPercent,
				0,
				100,
			) ?? DEFAULT_SETTINGS.quotaStopPercent,
		ignoredPathsText:
			typeof rec.ignoredPathsText === "string"
				? rec.ignoredPathsText
				: DEFAULT_SETTINGS.ignoredPathsText,
	};
}

export class CloudSyncSettingTab extends PluginSettingTab {
	private unsubscribe: (() => void) | null = null;
	private statusCardEl: HTMLElement | null = null;
	private updateSectionEl: HTMLElement | null = null;
	private lastUpdateRenderKey: string | null = null;
	private testBtnEl: HTMLButtonElement | null = null;
	private syncBtnEl: HTMLButtonElement | null = null;
	private urlHintEl: HTMLElement | null = null;

	constructor(
		app: App,
		private readonly plugin: ObsidianCloudSyncPlugin,
	) {
		super(app, plugin);
	}

	display(): void {
		this.cleanupListener();
		const { containerEl } = this;
		containerEl.empty();

		this.statusCardEl = containerEl.createDiv({ cls: "cloud-sync-status-card" });
		this.renderStatusCard();
		void this.plugin.maybeRefreshQuotaOnSettingsOpen();

		new Setting(containerEl).setName(tr("常规", "General")).setHeading();

		new Setting(containerEl)
			.setName(tr("界面语言", "Interface language"))
			.setDesc(
				tr(
					"插件界面与日志使用的语言。",
					"Language used for the plugin UI and logs.",
				),
			)
			.addDropdown((dropdown) =>
				dropdown
					.addOption("auto", tr("跟随 Obsidian", "Follow Obsidian"))
					.addOption("en", "English")
					.addOption("zh", "简体中文")
					.setValue(this.plugin.settings.language)
					.onChange(async (value) => {
						const nextLang: PluginLanguage =
							value === "en" || value === "zh" ? value : "auto";
						this.plugin.settings.language = nextLang;
						setLocale(nextLang);
						await this.plugin.savePluginData();
						this.plugin.refreshStatusBar();
						this.display();
					}),
			);

		new Setting(containerEl).setName(tr("服务端连接", "Server connection")).setHeading();

		const urlSetting = new Setting(containerEl)
			.setName(tr("服务器地址", "Server URL"))
			.setDesc(
				tr(
					"Cloudflare Worker 的 HTTPS 地址。",
					"HTTPS URL of your Cloudflare Worker.",
				),
			)
			.addText((text) => {
				text
					.setPlaceholder("https://your-sync-worker.example.com")
					.setValue(this.plugin.settings.serverUrl)
					.onChange(async (value) => {
						this.plugin.settings.serverUrl = value.trim();
						this.updateUrlHint();
						await this.plugin.savePluginData();
						this.plugin.scheduleRealtimeConnectionRefresh();
					});
				text.inputEl.addEventListener("blur", () => {
					this.plugin.refreshRealtimeConnection();
				});
			});
		this.urlHintEl = urlSetting.descEl.createDiv({ cls: "cloud-sync-url-error" });
		this.updateUrlHint();

		let tokenInputEl: HTMLInputElement | null = null;
		const configDir = this.app.vault.configDir;
		new Setting(containerEl)
			.setName(tr("同步密钥", "Sync token"))
			.setDesc(
				tr(
					`对应服务端的 SYNC_TOKEN。密钥保存在本地 data.json 中，请勿用其他同步工具同步 ${configDir}/plugins/。`,
					`Matches SYNC_TOKEN on the server. Stored locally in data.json; do not sync ${configDir}/plugins/ with other tools.`,
				),
			)
			.addText((text) => {
				tokenInputEl = text.inputEl;
				text.inputEl.type = "password";
				text
					.setPlaceholder(tr("输入 SYNC_TOKEN", "Enter SYNC_TOKEN"))
					.setValue(this.plugin.settings.syncToken)
					.onChange(async (value) => {
						this.plugin.settings.syncToken = value.trim();
						await this.plugin.savePluginData();
						this.plugin.scheduleRealtimeConnectionRefresh();
					});
				text.inputEl.addEventListener("blur", () => {
					this.plugin.refreshRealtimeConnection();
				});
			})
			.addButton((btn) => {
				btn.setButtonText(tr("显示", "Show")).onClick(() => {
					if (!tokenInputEl) return;
					const reveal = tokenInputEl.type === "password";
					tokenInputEl.type = reveal ? "text" : "password";
					btn.setButtonText(reveal ? tr("隐藏", "Hide") : tr("显示", "Show"));
				});
			});

		new Setting(containerEl)
			.setName(tr("设备标识", "Device ID"))
			.setDesc(
				tr(
					"用于标记同步来源与冲突副本命名，如 Desktop、MacBook、iPhone。",
					"Identifies this device in sync history and conflict copies, e.g. Desktop or iPhone.",
				),
			)
			.addText((text) => {
				text
					.setValue(this.plugin.settings.deviceId)
					.onChange(async (value) => {
						this.plugin.settings.deviceId = sanitizeDeviceId(value);
						await this.plugin.savePluginData();
						this.plugin.scheduleRealtimeConnectionRefresh();
					});
				text.inputEl.addEventListener("blur", () => {
					text.setValue(this.plugin.settings.deviceId);
					this.plugin.refreshRealtimeConnection();
				});
			});

		new Setting(containerEl).setName(tr("自动同步", "Auto-sync")).setHeading();

		new Setting(containerEl)
			.setName(tr("启动时自动同步", "Sync on startup"))
			.setDesc(
				tr(
					"打开 Obsidian 时自动执行一次同步。",
					"Run a sync automatically when Obsidian opens.",
				),
			)
			.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.syncOnStartup).onChange(async (value) => {
					this.plugin.settings.syncOnStartup = value;
					await this.plugin.savePluginData();
				}),
			);

		new Setting(containerEl)
			.setName(tr("暂停自动同步", "Pause auto-sync"))
			.setDesc(
				tr(
					"暂停自动同步与实时拉取，不影响手动同步。",
					"Pause automatic sync and realtime pulls without affecting manual sync.",
				),
			)
			.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.autoSyncPaused).onChange(async (value) => {
					await this.plugin.setAutoSyncPaused(value);
				}),
			);

		new Setting(containerEl)
			.setName(tr("实时同步推送", "Realtime push"))
			.setDesc(
				tr(
					"通过 WebSocket 接收远端变更通知并触发同步。",
					"Receive remote change notifications over WebSocket to trigger sync.",
				),
			)
			.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.realtimeSyncEnabled).onChange(async (value) => {
					this.plugin.settings.realtimeSyncEnabled = value;
					await this.plugin.savePluginData();
					this.plugin.refreshRealtimeConnection();
				}),
			);

		this.addNumericSetting(containerEl, {
			name: tr("编辑后同步延迟（秒）", "Sync delay after edits (seconds)"),
			desc: tr(
				"停止编辑后等待同步的秒数，设为 0 关闭（0–60）。",
				"Seconds to wait after editing before syncing. Set to 0 to disable (0–60).",
			),
			get: () => this.plugin.settings.syncOnEditDebounceSeconds,
			set: (v) => {
				this.plugin.settings.syncOnEditDebounceSeconds = v;
			},
			fallback: 4,
			min: 0,
			max: 60,
		});

		this.addNumericSetting(containerEl, {
			name: tr("定时同步间隔（分钟）", "Periodic sync interval (minutes)"),
			desc: tr(
				"定期检查远端变更的间隔，设为 0 关闭（0–120）。",
				"Interval for checking remote changes. Set to 0 to disable (0–120).",
			),
			get: () => this.plugin.settings.autoSyncIntervalMinutes,
			set: (v) => {
				this.plugin.settings.autoSyncIntervalMinutes = v;
			},
			fallback: 2,
			min: 0,
			max: 120,
			afterSave: () => this.plugin.restartPeriodicSync(),
		});

		this.addNumericSetting(containerEl, {
			name: tr("大文件传输提示阈值（MB）", "Large file transfer notice (MB)"),
			desc: tr(
				"后台传输达到该体积的文件时显示进度提示，设为 0 关闭（默认 2 MB）。",
				"Show transfer progress for background files at or above this size. Set to 0 to disable (default 2 MB).",
			),
			get: () => this.plugin.settings.largeTransferNoticeMB,
			set: (v) => {
				this.plugin.settings.largeTransferNoticeMB = v;
			},
			fallback: 2,
			min: 0,
			max: 500,
			allowDecimal: true,
			afterSave: () => {
				this.plugin.refreshLargeTransferThreshold();
			},
		});

		new Setting(containerEl)
			.setName(tr("同步范围与额度", "Scope & quota"))
			.setHeading();

		this.addNumericSetting(containerEl, {
			name: tr("单文件大小上限（MB）", "Max file size (MB)"),
			desc: tr(
				"跳过超过该体积的文件，设为 0 不限制（默认 200 MB，上限 500 MB）。",
				"Skip files larger than this size. Set to 0 for no limit (default 200 MB, max 500 MB).",
			),
			get: () => this.plugin.settings.maxFileSizeMB,
			set: (v) => {
				this.plugin.settings.maxFileSizeMB = v;
			},
			fallback: 200,
			min: 0,
			max: 500,
		});

		this.addNumericSetting(containerEl, {
			name: tr("R2 额度上限（GB）", "R2 quota limit (GB)"),
			desc: tr(
				"用于计算已用比例的容量上限，设为 0 使用服务端默认值（默认 10 GB）。",
				"Storage cap used to calculate usage percentage. Set to 0 to use the server default (default 10 GB).",
			),
			get: () => this.plugin.settings.quotaGb,
			set: (v) => {
				this.plugin.settings.quotaGb = v;
			},
			fallback: 10,
			min: 0,
			max: 10000,
			allowDecimal: true,
			afterSave: () => {
				this.renderStatusCard();
				this.plugin.syncQuotaPolicyToServer();
			},
		});

		this.addNumericSetting(containerEl, {
			name: tr("R2 额度保护上限（%）", "R2 quota protection limit (%)"),
			desc: tr(
				"已用容量达到该比例时停止写入，设为 0 不限制（0–100）。",
				"Stop writes when storage usage reaches this percentage. Set to 0 to disable (0–100).",
			),
			get: () => this.plugin.settings.quotaStopPercent,
			set: (v) => {
				this.plugin.settings.quotaStopPercent = v;
			},
			fallback: 95,
			min: 0,
			max: 100,
			afterSave: () => {
				this.renderStatusCard();
				this.plugin.syncQuotaPolicyToServer();
			},
		});

		new Setting(containerEl)
			.setName(tr("忽略路径", "Ignored paths"))
			.setDesc(
				tr(
					`每行填写一个目录或文件路径前缀（如 ${configDir}/、.trash/、Private/）。`,
					`One folder or file prefix per line (e.g. ${configDir}/, .trash/, Private/).`,
				),
			)
			.addTextArea((area) => {
				area.inputEl.rows = 4;
				area
					.setValue(this.plugin.settings.ignoredPathsText)
					.onChange(async (value) => {
						this.plugin.settings.ignoredPathsText = value;
						await this.plugin.savePluginData();
					});
			});

		new Setting(containerEl).setName(tr("操作与诊断", "Actions & diagnostics")).setHeading();

		const actionsEl = containerEl.createDiv({ cls: "cloud-sync-settings-actions" });

		new Setting(actionsEl)
			.addButton((btn) => {
				this.testBtnEl = btn.buttonEl;
				btn.setButtonText(
					this.plugin.isTestingConnection()
						? tr("测试连接中...", "Testing...")
						: tr("测试连接", "Test connection"),
				).onClick(async () => {
					await this.plugin.testConnection();
				});
			})
			.addButton((btn) => {
				this.syncBtnEl = btn.buttonEl;
				btn
					.setButtonText(
						this.plugin.isSyncing() ? tr("同步中...", "Syncing...") : tr("立即同步", "Sync now"),
					)
					.setCta()
					.onClick(async () => {
						await this.plugin.triggerSync(true);
					});
			})
			.addButton((btn) =>
				btn.setButtonText(tr("查看日志", "View logs")).onClick(() => {
					new SyncStatusModal(this.app, this.plugin).open();
				}),
			)
			.addButton((btn) =>
				btn.setButtonText(tr("刷新额度", "Refresh quota")).onClick(async () => {
					await this.plugin.refreshR2Usage(true, true);
				}),
			)
			.addButton((btn) =>
				btn.setButtonText(tr("重置同步游标", "Reset sync cursor")).onClick(async () => {
					await this.plugin.resetSyncCursor();
					new Notice(
						tr(
							"已重置本地同步游标，下次同步将重新校验全部文件。",
							"Local sync cursor reset; the next sync will reconcile all files.",
						),
						5000,
					);
				}),
			);

		this.updateActionButtons();

		new Setting(containerEl).setName(tr("版本与更新", "Version & updates")).setHeading();
		this.updateSectionEl = containerEl.createDiv({ cls: "cloud-sync-update-box" });
		this.lastUpdateRenderKey = null;
		this.renderUpdateSection();

		this.unsubscribe = this.plugin.subscribeStatus(() => {
			this.renderStatusCard();
			this.updateActionButtons();
			this.renderUpdateSection();
		});
	}

	hide(): void {
		this.cleanupListener();
		this.statusCardEl = null;
		this.updateSectionEl = null;
		this.lastUpdateRenderKey = null;
		this.testBtnEl = null;
		this.syncBtnEl = null;
		this.urlHintEl = null;
	}

	private updateUrlHint(): void {
		const el = this.urlHintEl;
		if (!el) return;
		const raw = this.plugin.settings.serverUrl.trim();
		if (!raw) {
			el.setText("");
			el.toggleClass("is-hidden", true);
			return;
		}
		const check = validateServerUrl(raw);
		if (check.ok) {
			el.setText("");
			el.toggleClass("is-hidden", true);
		} else {
			el.setText(check.error);
			el.toggleClass("is-hidden", false);
		}
	}

	private addNumericSetting(
		containerEl: HTMLElement,
		cfg: {
			name: string;
			desc: string;
			get: () => number;
			set: (value: number) => void;
			fallback: number;
			min: number;
			max: number;
			allowDecimal?: boolean;
			afterSave?: (value: number) => void;
		},
	): void {
		new Setting(containerEl)
			.setName(cfg.name)
			.setDesc(cfg.desc)
			.addText((text) => {
				text.inputEl.inputMode = cfg.allowDecimal ? "decimal" : "numeric";
				text
					.setValue(String(cfg.get()))
					.onChange(async (value) => {
						const trimmed = value.trim();
						if (cfg.allowDecimal) {
							if (!/^\d+(?:\.\d{1,2})?$/.test(trimmed)) return;
						} else if (!/^-?\d+$/.test(trimmed)) {
							return;
						}
						const next = cfg.allowDecimal
							? parseBoundedNumber(trimmed, cfg.fallback, cfg.min, cfg.max, 2)
							: parseBoundedInt(trimmed, cfg.fallback, cfg.min, cfg.max);
						if (next === null) return;
						if (cfg.allowDecimal && next > 0 && next < 0.1) return;
						cfg.set(next);
						await this.plugin.savePluginData();
						cfg.afterSave?.(next);
					});
				text.inputEl.addEventListener("blur", () => {
					const parsed = cfg.allowDecimal
						? parseBoundedNumber(text.getValue(), cfg.fallback, cfg.min, cfg.max, 2)
						: parseBoundedInt(text.getValue(), cfg.fallback, cfg.min, cfg.max);
					const rawNext = parsed ?? cfg.get();
					const next = cfg.allowDecimal && rawNext > 0 && rawNext < 0.1 ? 0.1 : rawNext;
					const changed = next !== cfg.get();
					cfg.set(next);
					text.setValue(String(next));
					if (changed) {
						void this.plugin.savePluginData().then(() => {
							cfg.afterSave?.(next);
						});
					}
				});
			});
	}

	private cleanupListener(): void {
		if (this.unsubscribe) {
			this.unsubscribe();
			this.unsubscribe = null;
		}
	}

	private updateActionButtons(): void {
		if (this.testBtnEl) {
			const testing = this.plugin.isTestingConnection();
			this.testBtnEl.disabled = testing;
			this.testBtnEl.setText(testing ? tr("测试连接中...", "Testing...") : tr("测试连接", "Test connection"));
		}
		if (this.syncBtnEl) {
			const syncing = this.plugin.isSyncing();
			const updating = this.plugin.getUpdateState().updating;
			this.syncBtnEl.disabled = syncing || updating;
			this.syncBtnEl.setText(syncing ? tr("同步中...", "Syncing...") : tr("立即同步", "Sync now"));
		}
	}

	private renderUpdateSection(): void {
		const container = this.updateSectionEl;
		if (!container) return;

		const state = this.plugin.getUpdateState();
		const syncing = this.plugin.isSyncing();
		const renderKey = JSON.stringify([
			this.plugin.settings.language,
			state.currentVersion,
			state.checking,
			state.updating,
			state.checkedAt,
			state.error,
			syncing,
			state.release
				? [state.release.latestVersion, state.release.hasUpdate, state.release.notes]
				: null,
		]);
		if (this.lastUpdateRenderKey === renderKey) {
			return;
		}
		this.lastUpdateRenderKey = renderKey;
		container.empty();
		const descParts: string[] = [
			tr(`当前版本：v${state.currentVersion}`, `Current version: v${state.currentVersion}`),
		];
		if (state.release) {
			if (state.release.hasUpdate) {
				descParts.push(
					tr(
						`发现新版本：v${state.release.latestVersion}`,
						`Update available: v${state.release.latestVersion}`,
					),
				);
			} else {
				descParts.push(
					tr(
						`已是最新（v${state.release.latestVersion}）`,
						`Up to date (v${state.release.latestVersion})`,
					),
				);
			}
		} else if (state.checkedAt && !state.error) {
			descParts.push(
				tr(
					`上次检查：${formatLogTimestamp(state.checkedAt)}`,
					`Last checked: ${formatLogTimestamp(state.checkedAt)}`,
				),
			);
		}

		const setting = new Setting(container)
			.setName(tr("插件更新", "Plugin updates"))
			.setDesc(descParts.join(" · "))
			.addButton((btn) => {
				btn
					.setButtonText(
						state.checking
							? tr("检查中...", "Checking...")
							: tr("检查更新", "Check for updates"),
					)
					.setDisabled(state.checking || state.updating)
					.onClick(async () => {
						await this.plugin.checkForUpdates(true);
					});
			});

		if (state.release?.hasUpdate) {
			const latestVer = state.release.latestVersion;
			setting.addButton((btn) => {
				btn
					.setButtonText(
						state.updating
							? tr("更新中...", "Updating...")
							: tr(`更新到 v${latestVer}`, `Update to v${latestVer}`),
					)
					.setCta()
					.setDisabled(state.checking || state.updating || syncing)
					.onClick(async () => {
						await this.plugin.installLatestUpdate();
					});
			});
		}

		if (state.release?.hasUpdate && state.release.notes) {
			const preview =
				state.release.notes.length > 360
					? `${state.release.notes.slice(0, 359)}…`
					: state.release.notes;
			setting.descEl.createDiv({
				cls: "cloud-sync-update-notes",
				text: preview,
			});
		}

		if (state.error) {
			setting.descEl.createDiv({
				cls: "cloud-sync-error-box",
				text: state.error,
			});
		}
	}

	private renderStatusCard(): void {
		const card = this.statusCardEl;
		if (!card) return;
		card.empty();

		const snap = this.plugin.getStatusSnapshot();
		const trackedCount = Object.keys(this.plugin.syncState.syncedFiles).length;

		const header = card.createDiv({ cls: "cloud-sync-card-header" });
		header.createEl("strong", { text: tr("同步状态", "Sync status") });

		const isErrorState = snap.status === "partial_error" || snap.status === "error";
		const isPaused = snap.status !== "syncing" && !isErrorState && this.plugin.settings.autoSyncPaused;
		const badge = header.createSpan({
			cls: `cloud-sync-badge is-${isPaused ? "paused" : snap.status}`,
		});
		if (snap.status === "syncing") {
			badge.setText(
				tr(`同步中 · ${formatPhaseLabel(snap.phase)}`, `Syncing · ${formatPhaseLabel(snap.phase)}`),
			);
		} else if (isPaused) {
			badge.setText(tr("自动同步已暂停", "Auto-sync paused"));
		} else if (snap.status === "success") {
			badge.setText(tr("同步正常", "Up to date"));
		} else if (snap.status === "partial_error") {
			badge.setText(tr("部分文件失败", "Partial failure"));
		} else if (snap.status === "error") {
			badge.setText(tr("同步失败", "Sync failed"));
		} else {
			badge.setText(tr("空闲", "Idle"));
		}

		if (snap.status === "syncing") {
			const pct = snap.total > 0 ? Math.min(100, Math.round((snap.current / snap.total) * 100)) : 15;
			const barOuter = card.createDiv({ cls: "cloud-sync-progress-track" });
			const barInner = barOuter.createDiv({ cls: "cloud-sync-progress-bar" });
			barInner.style.width = `${pct}%`;

			const chunkPart = snap.chunkTotal
				? tr(
						` (分片 ${snap.chunkCurrent ?? 0}/${snap.chunkTotal})`,
						` (chunk ${snap.chunkCurrent ?? 0}/${snap.chunkTotal})`,
					)
				: "";
			const progressText =
				snap.total > 0
					? `${formatPhaseLabel(snap.phase)}: ${snap.current}/${snap.total}${chunkPart}${snap.currentPath ? ` · ${snap.currentPath}` : ""}`
					: `${formatPhaseLabel(snap.phase)}...`;
			card.createDiv({ cls: "cloud-sync-progress-text", text: progressText });
		}

		const grid = card.createDiv({ cls: "cloud-sync-meta-grid" });
		grid.createDiv({
			text: tr(`已追踪文件：${trackedCount} 个`, `Tracked files: ${trackedCount}`),
		});
		grid.createDiv({
			text: tr(`同步游标：seq=${this.plugin.syncState.lastSeq}`, `Cursor: seq=${this.plugin.syncState.lastSeq}`),
		});
		const rtState = this.plugin.getRealtimeState();
		const rtLabel =
			rtState === "connected"
				? tr("实时推送：已连接", "Realtime: connected")
				: rtState === "connecting"
					? tr("实时推送：连接中", "Realtime: connecting")
					: this.plugin.settings.realtimeSyncEnabled && !this.plugin.settings.autoSyncPaused
						? tr("实时推送：未连接", "Realtime: disconnected")
						: tr("实时推送：已关闭", "Realtime: off");
		grid.createSpan({ cls: `cloud-sync-rt-pill is-${rtState}`, text: rtLabel });
		grid.createDiv({
			text: tr(
				`上次同步：${snap.lastSyncAt ? new Date(snap.lastSyncAt).toLocaleString() : "尚未同步"}`,
				`Last synced: ${snap.lastSyncAt ? new Date(snap.lastSyncAt).toLocaleString() : "Never"}`,
			),
		});

		const effectiveStats = snap.lastChangeStats ?? snap.lastStats;
		const effectiveAt = snap.lastChangeAt ?? snap.lastSyncAt;
		if (effectiveStats) {
			const s = effectiveStats;
			const timeTag = effectiveAt
				? tr(`（${formatLogTimestamp(effectiveAt)}）`, ` (${formatLogTimestamp(effectiveAt)})`)
				: "";
			card.createDiv({
				cls: "cloud-sync-stats-line",
				text: tr(
					`最近更新${timeTag}：${formatSyncSummaryParts(s)}`,
					`Last changes${timeTag}: ${formatSyncSummaryParts(s)}`,
				),
			});
		}

		const quota = this.plugin.getCachedQuota();
		const quotaBox = card.createDiv({ cls: "cloud-sync-quota-box" });
		if (quota) {
			const sourceLabel =
				quota.source === "cloudflare-api"
					? tr("Cloudflare 官方统计", "Cloudflare metrics")
					: tr("D1 估算", "D1 estimate");
			const stopPct = this.plugin.settings.quotaStopPercent;
			const limitSuffix = stopPct > 0 ? tr(` · 上限 ${stopPct}%`, ` · limit ${stopPct}%`) : "";
			quotaBox.createDiv({
				cls: "cloud-sync-quota-text",
				text: tr(
					`R2 已用额度：${formatQuotaBytes(quota.usedBytes)} / ${formatQuotaBytes(quota.freeQuotaBytes)}（${quota.usedPercent.toFixed(1)}% · ${quota.objectCount} 个对象 · ${sourceLabel}${limitSuffix}）`,
					`R2 usage: ${formatQuotaBytes(quota.usedBytes)} / ${formatQuotaBytes(quota.freeQuotaBytes)} (${quota.usedPercent.toFixed(1)}% · ${quota.objectCount} objects · ${sourceLabel}${limitSuffix})`,
				),
			});
			const barTrack = quotaBox.createDiv({ cls: "cloud-sync-quota-track" });
			const barFill = barTrack.createDiv({ cls: "cloud-sync-quota-bar" });
			barFill.style.width = `${Math.max(1, Math.min(100, quota.usedPercent))}%`;
			if (stopPct > 0 && quota.usedPercent >= stopPct) {
				barFill.addClass("is-danger");
			} else if (quota.usedPercent >= 80) {
				barFill.addClass("is-warning");
			}
			if (quota.apiError) {
				quotaBox.createDiv({
					cls: "cloud-sync-rev-meta",
					text: tr(
						`官方统计暂不可用（${quota.apiError}），当前显示 D1 估算值。`,
						`Cloudflare metrics unavailable (${quota.apiError}); showing D1 estimate.`,
					),
				});
			}
		} else {
			quotaBox.createDiv({
				cls: "cloud-sync-quota-text",
				text: tr("R2 已用额度：尚未获取", "R2 usage: not loaded"),
			});
		}

		if (snap.lastError) {
			card.createDiv({
				cls: "cloud-sync-error-box",
				text: tr(`最近错误：${snap.lastError}`, `Last error: ${snap.lastError}`),
			});
		}

		if (snap.logs.length > 0) {
			const logBox = card.createDiv({ cls: "cloud-sync-log-box is-compact" });
			for (const entry of [...snap.logs].slice(-8).reverse()) {
				const row = logBox.createDiv({ cls: `cloud-sync-log-row is-${entry.level}` });
				row.setText(`[${formatLogTimestamp(entry.time)}] ${entry.message}`);
			}
		}
	}
}
