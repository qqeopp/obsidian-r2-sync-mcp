import { App, Notice, PluginSettingTab, Setting, type ToggleComponent } from "obsidian";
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
import { formatLocaleDateTime, getLocale, type PluginLanguage, setLocale, tr } from "./i18n";
import type ObsidianCloudSyncPlugin from "./main";
import { SyncStatusModal } from "./modals";

const INPUT_DEBOUNCE_MS = 400;
const RESET_CONFIRM_TIMEOUT_MS = 6000;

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
	const rawQuotaStr = toNumericString(rec.quotaGb, DEFAULT_SETTINGS.quotaGb);
	const rawQuotaNum = Number(rawQuotaStr.trim());
	const parsedQuotaGb =
		parseBoundedNumber(rawQuotaStr, DEFAULT_SETTINGS.quotaGb, 0, 10000, 2) ??
		DEFAULT_SETTINGS.quotaGb;
	const quotaGb =
		parsedQuotaGb > 0 && parsedQuotaGb < 0.1
			? 0.1
			: Number.isFinite(rawQuotaNum) && rawQuotaNum > 0 && parsedQuotaGb === 0
				? 0.1
				: parsedQuotaGb;

	const rawLargeNoticeStr = toNumericString(
		rec.largeTransferNoticeMB,
		DEFAULT_SETTINGS.largeTransferNoticeMB,
	);
	const rawLargeNoticeNum = Number(rawLargeNoticeStr.trim());
	const parsedLargeNotice =
		parseBoundedNumber(rawLargeNoticeStr, DEFAULT_SETTINGS.largeTransferNoticeMB, 0, 500, 1) ??
		DEFAULT_SETTINGS.largeTransferNoticeMB;
	const largeTransferNoticeMB =
		parsedLargeNotice > 0 && parsedLargeNotice < 0.1
			? 0.1
			: Number.isFinite(rawLargeNoticeNum) && rawLargeNoticeNum > 0 && parsedLargeNotice === 0
				? 0.1
				: parsedLargeNotice;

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
		largeTransferNoticeMB,
		maxFileSizeMB:
			parseBoundedInt(
				toNumericString(rec.maxFileSizeMB, DEFAULT_SETTINGS.maxFileSizeMB),
				DEFAULT_SETTINGS.maxFileSizeMB,
				0,
				500,
			) ?? DEFAULT_SETTINGS.maxFileSizeMB,
		quotaGb,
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

function applyRawTextInputAttributes(el: HTMLInputElement | HTMLTextAreaElement): void {
	el.spellcheck = false;
	el.setAttribute("autocapitalize", "off");
	el.setAttribute("autocorrect", "off");
	el.setAttribute("autocomplete", "off");
}

interface StatusCardRefs {
	badgeEl: HTMLElement;
	progressWrapEl: HTMLElement;
	progressTrackEl: HTMLElement;
	progressBarEl: HTMLElement;
	progressTextEl: HTMLElement;
	trackedEl: HTMLElement;
	cursorEl: HTMLElement;
	rtPillEl: HTMLElement;
	lastSyncEl: HTMLElement;
	statsLineEl: HTMLElement;
	quotaTextEl: HTMLElement;
	quotaTrackEl: HTMLElement;
	quotaFillEl: HTMLElement;
	quotaApiErrEl: HTMLElement;
	errorBoxEl: HTMLElement;
	logBoxEl: HTMLElement;
}

export class CloudSyncSettingTab extends PluginSettingTab {
	private unsubscribe: (() => void) | null = null;
	private statusCardRefs: StatusCardRefs | null = null;
	private lastStatusLogKey = "";
	private updateDescEl: HTMLElement | null = null;
	private checkUpdateBtnEl: HTMLButtonElement | null = null;
	private installUpdateBtnEl: HTMLButtonElement | null = null;
	private updateExtraEl: HTMLElement | null = null;
	private lastUpdateRenderKey: string | null = null;
	private testBtnEl: HTMLButtonElement | null = null;
	private syncBtnEl: HTMLButtonElement | null = null;
	private resetCursorBtnEl: HTMLButtonElement | null = null;
	private confirmingResetCursor = false;
	private resetConfirmTimer: number | null = null;
	private pauseToggle: ToggleComponent | null = null;
	private urlHintEl: HTMLElement | null = null;
	private pendingFlushes = new Set<() => void>();

	constructor(
		app: App,
		private readonly plugin: ObsidianCloudSyncPlugin,
	) {
		super(app, plugin);
	}

	display(): void {
		this.cleanupTabState(true);
		const { containerEl } = this;
		containerEl.empty();
		containerEl.addClass("cloud-sync-settings");

		const statusCardEl = containerEl.createDiv({ cls: "cloud-sync-status-card" });
		this.statusCardRefs = this.createStatusCard(statusCardEl);
		this.renderStatusCard();
		void this.plugin.maybeRefreshQuotaOnSettingsOpen();

		new Setting(containerEl).setName(tr("常规", "General")).setHeading();

		new Setting(containerEl)
			.setName(tr("界面语言", "Interface language"))
			.setDesc(
				tr("插件界面与日志使用的语言。", "Language used for the plugin UI and logs."),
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
						this.plugin.refreshLocaleUI();
						this.display();
					}),
			);

		new Setting(containerEl).setName(tr("服务端连接", "Server connection")).setHeading();

		const urlSetting = new Setting(containerEl)
			.setName(tr("服务器地址", "Server URL"))
			.setDesc(
				tr("Cloudflare Worker 的 HTTPS 地址。", "HTTPS URL of your Cloudflare Worker."),
			)
			.setClass("cloud-sync-setting-wide")
			.addText((text) => {
				text.inputEl.inputMode = "url";
				applyRawTextInputAttributes(text.inputEl);
				let dirty = false;
				let timer: number | null = null;
				const commit = (immediateRealtime: boolean) => {
					if (timer !== null) {
						window.clearTimeout(timer);
						timer = null;
					}
					if (!dirty) return;
					dirty = false;
					const trimmed = text.getValue().trim();
					if (trimmed !== this.plugin.settings.serverUrl) {
						this.plugin.settings.serverUrl = trimmed;
						void this.plugin.savePluginData();
						if (immediateRealtime) {
							this.plugin.refreshRealtimeConnection();
						} else {
							this.plugin.scheduleRealtimeConnectionRefresh();
						}
					} else if (immediateRealtime) {
						this.plugin.refreshRealtimeConnection();
					}
				};
				this.pendingFlushes.add(() => commit(false));

				text
					.setPlaceholder("https://your-sync-worker.example.com")
					.setValue(this.plugin.settings.serverUrl)
					.onChange((value) => {
						dirty = true;
						this.updateUrlHint(value.trim());
						if (timer !== null) window.clearTimeout(timer);
						timer = window.setTimeout(() => commit(false), INPUT_DEBOUNCE_MS);
					});
				text.inputEl.addEventListener("blur", () => {
					commit(true);
				});
			});
		this.urlHintEl = urlSetting.descEl.createDiv({ cls: "cloud-sync-url-error" });
		this.updateUrlHint(this.plugin.settings.serverUrl.trim());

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
			.setClass("cloud-sync-setting-token")
			.addText((text) => {
				tokenInputEl = text.inputEl;
				text.inputEl.type = "password";
				applyRawTextInputAttributes(text.inputEl);
				let dirty = false;
				let timer: number | null = null;
				const commit = (immediateRealtime: boolean) => {
					if (timer !== null) {
						window.clearTimeout(timer);
						timer = null;
					}
					if (!dirty) return;
					dirty = false;
					const trimmed = text.getValue().trim();
					if (trimmed !== this.plugin.settings.syncToken) {
						this.plugin.settings.syncToken = trimmed;
						void this.plugin.savePluginData();
						if (immediateRealtime) {
							this.plugin.refreshRealtimeConnection();
						} else {
							this.plugin.scheduleRealtimeConnectionRefresh();
						}
					}
				};
				this.pendingFlushes.add(() => commit(false));

				text
					.setPlaceholder(tr("输入 SYNC_TOKEN", "Enter SYNC_TOKEN"))
					.setValue(this.plugin.settings.syncToken)
					.onChange(() => {
						dirty = true;
						if (timer !== null) window.clearTimeout(timer);
						timer = window.setTimeout(() => commit(false), INPUT_DEBOUNCE_MS);
					});
				text.inputEl.addEventListener("blur", () => {
					commit(true);
				});
			})
			.addButton((btn) => {
				btn.buttonEl.setAttribute("aria-pressed", "false");
				btn.buttonEl.setAttribute("aria-label", tr("显示同步密钥", "Show sync token"));
				btn.setButtonText(tr("显示", "Show")).onClick(() => {
					if (!tokenInputEl) return;
					const reveal = tokenInputEl.type === "password";
					tokenInputEl.type = reveal ? "text" : "password";
					btn.setButtonText(reveal ? tr("隐藏", "Hide") : tr("显示", "Show"));
					btn.buttonEl.setAttribute("aria-pressed", String(reveal));
					btn.buttonEl.setAttribute(
						"aria-label",
						reveal ? tr("隐藏同步密钥", "Hide sync token") : tr("显示同步密钥", "Show sync token"),
					);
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
			.setClass("cloud-sync-setting-wide")
			.addText((text) => {
				applyRawTextInputAttributes(text.inputEl);
				let dirty = false;
				let timer: number | null = null;
				const commit = (immediateRealtime: boolean, normalizeField: boolean) => {
					if (timer !== null) {
						window.clearTimeout(timer);
						timer = null;
					}
					if (!dirty) return;
					dirty = false;
					const next = sanitizeDeviceId(text.getValue());
					if (normalizeField) {
						text.setValue(next);
					}
					if (next !== this.plugin.settings.deviceId) {
						this.plugin.settings.deviceId = next;
						void this.plugin.savePluginData();
						if (immediateRealtime) {
							this.plugin.refreshRealtimeConnection();
						} else {
							this.plugin.scheduleRealtimeConnectionRefresh();
						}
					}
				};
				this.pendingFlushes.add(() => commit(false, false));

				text.setValue(this.plugin.settings.deviceId).onChange(() => {
					dirty = true;
					if (timer !== null) window.clearTimeout(timer);
					timer = window.setTimeout(() => commit(false, false), INPUT_DEBOUNCE_MS);
				});
				text.inputEl.addEventListener("blur", () => {
					commit(true, true);
				});
			});

		new Setting(containerEl).setName(tr("自动同步", "Auto-sync")).setHeading();

		new Setting(containerEl)
			.setName(tr("启动时自动同步", "Sync on startup"))
			.setDesc(
				tr("打开 Obsidian 时自动执行一次同步。", "Run a sync automatically when Obsidian opens."),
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
			.addToggle((toggle) => {
				this.pauseToggle = toggle;
				toggle.setValue(this.plugin.settings.autoSyncPaused).onChange(async (value) => {
					await this.plugin.setAutoSyncPaused(value);
				});
			});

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
			decimals: 1,
			afterSave: () => {
				this.plugin.refreshLargeTransferThreshold();
			},
		});

		new Setting(containerEl).setName(tr("同步范围与额度", "Scope and quota")).setHeading();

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
			decimals: 2,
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
			.setClass("cloud-sync-setting-textarea")
			.addTextArea((area) => {
				area.inputEl.rows = 4;
				applyRawTextInputAttributes(area.inputEl);
				let dirty = false;
				let timer: number | null = null;
				const commit = () => {
					if (timer !== null) {
						window.clearTimeout(timer);
						timer = null;
					}
					if (!dirty) return;
					dirty = false;
					const next = area.getValue();
					if (next !== this.plugin.settings.ignoredPathsText) {
						this.plugin.settings.ignoredPathsText = next;
						void this.plugin.savePluginData();
					}
				};
				this.pendingFlushes.add(commit);

				area.setValue(this.plugin.settings.ignoredPathsText).onChange(() => {
					dirty = true;
					if (timer !== null) window.clearTimeout(timer);
					timer = window.setTimeout(commit, INPUT_DEBOUNCE_MS);
				});
				area.inputEl.addEventListener("blur", commit);
			});

		new Setting(containerEl).setName(tr("操作与诊断", "Actions and diagnostics")).setHeading();

		new Setting(containerEl)
			.setClass("cloud-sync-actions-setting")
			.addButton((btn) => {
				this.testBtnEl = btn.buttonEl;
				btn
					.setButtonText(
						this.plugin.isTestingConnection()
							? tr("测试连接中...", "Testing...")
							: tr("测试连接", "Test connection"),
					)
					.onClick(async () => {
						this.flushPendingInputs();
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
						this.flushPendingInputs();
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
					this.flushPendingInputs();
					await this.plugin.refreshR2Usage(true, true);
				}),
			)
			.addButton((btn) => {
				this.resetCursorBtnEl = btn.buttonEl;
				btn.setButtonText(tr("重置同步游标", "Reset sync cursor")).onClick(async () => {
					if (this.plugin.isSyncing() || this.plugin.getUpdateState().updating) return;
					if (!this.confirmingResetCursor) {
						this.confirmingResetCursor = true;
						this.updateActionButtons();
						if (this.resetConfirmTimer !== null) {
							window.clearTimeout(this.resetConfirmTimer);
						}
						this.resetConfirmTimer = window.setTimeout(() => {
							this.resetConfirmTimer = null;
							this.confirmingResetCursor = false;
							this.updateActionButtons();
						}, RESET_CONFIRM_TIMEOUT_MS);
						return;
					}
					this.clearResetConfirmState();
					const ok = await this.plugin.resetSyncCursor();
					if (ok) {
						new Notice(
							tr(
								"已重置本地同步游标，下次同步将重新校验全部文件。",
								"Local sync cursor reset; the next sync will reconcile all files.",
							),
							5000,
						);
					}
				});
			});

		this.updateActionButtons();

		new Setting(containerEl).setName(tr("版本与更新", "Version and updates")).setHeading();
		const updateSetting = new Setting(containerEl)
			.setName(tr("插件更新", "Plugin updates"))
			.setClass("cloud-sync-update-setting")
			.addButton((btn) => {
				this.checkUpdateBtnEl = btn.buttonEl;
				btn.setButtonText(tr("检查更新", "Check for updates")).onClick(async () => {
					await this.plugin.checkForUpdates(true);
				});
			})
			.addButton((btn) => {
				this.installUpdateBtnEl = btn.buttonEl;
				btn.setCta().onClick(async () => {
					await this.plugin.installLatestUpdate();
				});
				btn.buttonEl.addClass("cloud-sync-hidden");
			});
		this.updateDescEl = updateSetting.descEl;
		this.updateExtraEl = containerEl.createDiv({
			cls: "cloud-sync-update-extra cloud-sync-hidden",
		});
		this.lastUpdateRenderKey = null;
		this.renderUpdateSection();

		this.unsubscribe = this.plugin.subscribeStatus(() => {
			this.syncLiveToggleValues();
			this.renderStatusCard();
			this.updateActionButtons();
			this.renderUpdateSection();
		});
	}

	hide(): void {
		this.cleanupTabState(true);
		this.statusCardRefs = null;
		this.lastStatusLogKey = "";
		this.updateDescEl = null;
		this.checkUpdateBtnEl = null;
		this.installUpdateBtnEl = null;
		this.updateExtraEl = null;
		this.lastUpdateRenderKey = null;
		this.testBtnEl = null;
		this.syncBtnEl = null;
		this.resetCursorBtnEl = null;
		this.pauseToggle = null;
		this.urlHintEl = null;
	}

	private flushPendingInputs(): void {
		for (const flush of this.pendingFlushes) {
			flush();
		}
	}

	private clearResetConfirmState(): void {
		this.confirmingResetCursor = false;
		if (this.resetConfirmTimer !== null) {
			window.clearTimeout(this.resetConfirmTimer);
			this.resetConfirmTimer = null;
		}
	}

	private cleanupTabState(flush: boolean): void {
		if (flush) {
			this.flushPendingInputs();
		}
		this.pendingFlushes.clear();
		this.clearResetConfirmState();
		if (this.unsubscribe) {
			this.unsubscribe();
			this.unsubscribe = null;
		}
	}

	private syncLiveToggleValues(): void {
		if (this.pauseToggle && this.pauseToggle.getValue() !== this.plugin.settings.autoSyncPaused) {
			this.pauseToggle.setValue(this.plugin.settings.autoSyncPaused);
		}
	}

	private updateUrlHint(rawInput?: string): void {
		const el = this.urlHintEl;
		if (!el) return;
		const raw = (rawInput ?? this.plugin.settings.serverUrl).trim();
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
			decimals?: number;
			afterSave?: (value: number) => void;
		},
	): void {
		const decimals = cfg.decimals ?? 2;
		const intRegex = cfg.min >= 0 ? /^\d+$/ : /^-?\d+$/;
		const decRegex = new RegExp(`^\\d+(?:\\.\\d{1,${decimals}})?$`);

		new Setting(containerEl)
			.setName(cfg.name)
			.setDesc(cfg.desc)
			.setClass("cloud-sync-setting-numeric")
			.addText((text) => {
				text.inputEl.inputMode = cfg.allowDecimal ? "decimal" : "numeric";
				applyRawTextInputAttributes(text.inputEl);

				let dirty = false;
				let timer: number | null = null;

				const parseValue = (raw: string, strict: boolean): number | null => {
					const trimmed = raw.trim();
					if (strict) {
						if (cfg.allowDecimal) {
							if (!decRegex.test(trimmed)) return null;
						} else if (!intRegex.test(trimmed)) {
							return null;
						}
					}
					const parsed = cfg.allowDecimal
						? parseBoundedNumber(trimmed, cfg.fallback, cfg.min, cfg.max, decimals)
						: parseBoundedInt(trimmed, cfg.fallback, cfg.min, cfg.max);
					if (parsed === null) return null;
					const rawNum = Number(trimmed);
					const roundedTinyPositiveToZero =
						cfg.allowDecimal && Number.isFinite(rawNum) && rawNum > 0 && parsed === 0;
					if ((cfg.allowDecimal && parsed > 0 && parsed < 0.1) || roundedTinyPositiveToZero) {
						return strict ? null : 0.1;
					}
					return parsed;
				};

				const commit = (finalize: boolean) => {
					if (timer !== null) {
						window.clearTimeout(timer);
						timer = null;
					}
					if (!dirty && !finalize) return;
					const parsed = parseValue(text.getValue(), !finalize);
					if (parsed === null) {
						if (finalize) {
							dirty = false;
							text.setValue(String(cfg.get()));
						}
						return;
					}
					dirty = false;
					const changed = parsed !== cfg.get();
					cfg.set(parsed);
					if (finalize) {
						text.setValue(String(parsed));
					}
					if (changed) {
						void this.plugin.savePluginData().then(() => {
							cfg.afterSave?.(parsed);
						});
					}
				};

				this.pendingFlushes.add(() => commit(true));

				text.setValue(String(cfg.get())).onChange(() => {
					dirty = true;
					if (timer !== null) window.clearTimeout(timer);
					timer = window.setTimeout(() => commit(false), INPUT_DEBOUNCE_MS);
				});
				text.inputEl.addEventListener("blur", () => {
					commit(true);
				});
				text.inputEl.addEventListener("keydown", (evt: KeyboardEvent) => {
					if (evt.key === "Enter") {
						commit(true);
					}
				});
			});
	}

	private updateActionButtons(): void {
		const syncing = this.plugin.isSyncing();
		const updating = this.plugin.getUpdateState().updating;
		if (this.testBtnEl) {
			const testing = this.plugin.isTestingConnection();
			this.testBtnEl.disabled = testing || updating;
			this.testBtnEl.setText(
				testing ? tr("测试连接中...", "Testing...") : tr("测试连接", "Test connection"),
			);
		}
		if (this.syncBtnEl) {
			this.syncBtnEl.disabled = syncing || updating;
			this.syncBtnEl.setText(syncing ? tr("同步中...", "Syncing...") : tr("立即同步", "Sync now"));
		}
		if (this.resetCursorBtnEl) {
			const disabled = syncing || updating;
			if (disabled && this.confirmingResetCursor) {
				this.clearResetConfirmState();
			}
			this.resetCursorBtnEl.disabled = disabled;
			this.resetCursorBtnEl.toggleClass("mod-warning", this.confirmingResetCursor);
			this.resetCursorBtnEl.setText(
				this.confirmingResetCursor
					? tr("再次点击确认重置", "Click again to confirm")
					: tr("重置同步游标", "Reset sync cursor"),
			);
		}
	}

	private renderUpdateSection(): void {
		if (
			!this.updateDescEl ||
			!this.checkUpdateBtnEl ||
			!this.installUpdateBtnEl ||
			!this.updateExtraEl
		) {
			return;
		}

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
		}
		if (state.checkedAt && !state.error) {
			descParts.push(
				tr(
					`上次检查：${formatLogTimestamp(state.checkedAt)}`,
					`Last checked: ${formatLogTimestamp(state.checkedAt)}`,
				),
			);
		}
		this.updateDescEl.setText(descParts.join(" · "));

		this.checkUpdateBtnEl.setText(
			state.checking ? tr("检查中...", "Checking...") : tr("检查更新", "Check for updates"),
		);
		this.checkUpdateBtnEl.disabled = state.checking || state.updating;

		const hasUpdate = Boolean(state.release?.hasUpdate);
		this.installUpdateBtnEl.toggleClass("cloud-sync-hidden", !hasUpdate);
		if (hasUpdate && state.release) {
			const latestVer = state.release.latestVersion;
			this.installUpdateBtnEl.setText(
				state.updating
					? tr("更新中...", "Updating...")
					: tr(`更新到 v${latestVer}`, `Update to v${latestVer}`),
			);
			this.installUpdateBtnEl.disabled = state.checking || state.updating || syncing;
		} else {
			this.installUpdateBtnEl.disabled = true;
		}

		this.updateExtraEl.empty();
		let hasExtra = false;
		if (hasUpdate && state.release?.notes) {
			const preview =
				state.release.notes.length > 360
					? `${state.release.notes.slice(0, 359)}…`
					: state.release.notes;
			this.updateExtraEl.createDiv({
				cls: "cloud-sync-update-notes",
				text: preview,
			});
			hasExtra = true;
		}
		if (state.error) {
			this.updateExtraEl.createDiv({
				cls: "cloud-sync-error-box",
				text: state.error,
			});
			hasExtra = true;
		}
		this.updateExtraEl.toggleClass("cloud-sync-hidden", !hasExtra);
	}

	private createStatusCard(card: HTMLElement): StatusCardRefs {
		const header = card.createDiv({ cls: "cloud-sync-card-header" });
		header.createEl("strong", { text: tr("同步状态", "Sync status") });
		const badgesEl = header.createDiv({ cls: "cloud-sync-card-badges" });
		const rtPillEl = badgesEl.createSpan({ cls: "cloud-sync-rt-pill" });
		const badgeEl = badgesEl.createSpan({ cls: "cloud-sync-badge" });

		const progressWrapEl = card.createDiv({ cls: "cloud-sync-hidden" });
		const progressTrackEl = progressWrapEl.createDiv({
			cls: "cloud-sync-progress-track",
			attr: {
				role: "progressbar",
				"aria-valuemin": "0",
				"aria-valuemax": "100",
				"aria-label": tr("同步进度", "Sync progress"),
			},
		});
		const progressBarEl = progressTrackEl.createDiv({ cls: "cloud-sync-progress-bar" });
		const progressTextEl = progressWrapEl.createDiv({ cls: "cloud-sync-progress-text" });

		const grid = card.createDiv({ cls: "cloud-sync-meta-grid" });
		const trackedEl = grid.createDiv();
		const cursorEl = grid.createDiv();
		const lastSyncEl = grid.createDiv();

		const statsLineEl = card.createDiv({ cls: "cloud-sync-stats-line cloud-sync-hidden" });

		const quotaBox = card.createDiv({ cls: "cloud-sync-quota-box" });
		const quotaTextEl = quotaBox.createDiv({ cls: "cloud-sync-quota-text" });
		const quotaTrackEl = quotaBox.createDiv({
			cls: "cloud-sync-quota-track cloud-sync-hidden",
			attr: {
				role: "progressbar",
				"aria-valuemin": "0",
				"aria-valuemax": "100",
				"aria-label": tr("R2 存储额度使用比例", "R2 storage quota usage"),
			},
		});
		const quotaFillEl = quotaTrackEl.createDiv({ cls: "cloud-sync-quota-bar" });
		const quotaApiErrEl = quotaBox.createDiv({ cls: "cloud-sync-rev-meta cloud-sync-hidden" });

		const errorBoxEl = card.createDiv({ cls: "cloud-sync-error-box cloud-sync-hidden" });
		const logBoxEl = card.createDiv({
			cls: "cloud-sync-log-box is-compact cloud-sync-hidden",
		});

		return {
			badgeEl,
			progressWrapEl,
			progressTrackEl,
			progressBarEl,
			progressTextEl,
			trackedEl,
			cursorEl,
			rtPillEl,
			lastSyncEl,
			statsLineEl,
			quotaTextEl,
			quotaTrackEl,
			quotaFillEl,
			quotaApiErrEl,
			errorBoxEl,
			logBoxEl,
		};
	}

	private renderStatusCard(): void {
		const refs = this.statusCardRefs;
		if (!refs) return;

		const snap = this.plugin.getStatusSnapshot();
		const trackedCount = Object.keys(this.plugin.syncState.syncedFiles).length;
		const locale = getLocale();

		const isErrorState = snap.status === "partial_error" || snap.status === "error";
		const isPaused = snap.status !== "syncing" && !isErrorState && this.plugin.settings.autoSyncPaused;
		const badgeState = isPaused ? "paused" : snap.status;
		refs.badgeEl.className = `cloud-sync-badge is-${badgeState}`;
		if (snap.status === "syncing") {
			refs.badgeEl.setText(
				tr(`同步中 · ${formatPhaseLabel(snap.phase)}`, `Syncing · ${formatPhaseLabel(snap.phase)}`),
			);
		} else if (isPaused) {
			refs.badgeEl.setText(tr("自动同步已暂停", "Auto-sync paused"));
		} else if (snap.status === "success") {
			refs.badgeEl.setText(tr("同步正常", "Up to date"));
		} else if (snap.status === "partial_error") {
			refs.badgeEl.setText(tr("部分文件失败", "Partial failure"));
		} else if (snap.status === "error") {
			refs.badgeEl.setText(tr("同步失败", "Sync failed"));
		} else {
			refs.badgeEl.setText(tr("空闲", "Idle"));
		}

		if (snap.status === "syncing") {
			refs.progressWrapEl.toggleClass("cloud-sync-hidden", false);
			const determinate = snap.total > 0;
			const pct = determinate ? Math.min(100, Math.round((snap.current / snap.total) * 100)) : 0;
			refs.progressBarEl.toggleClass("is-indeterminate", !determinate);
			if (determinate) {
				refs.progressBarEl.style.width = `${pct}%`;
				refs.progressTrackEl.setAttribute("aria-valuenow", String(pct));
			} else {
				refs.progressBarEl.style.width = "";
				refs.progressTrackEl.removeAttribute("aria-valuenow");
			}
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
			refs.progressTextEl.setText(progressText);
		} else {
			refs.progressWrapEl.toggleClass("cloud-sync-hidden", true);
		}

		refs.trackedEl.setText(
			tr(`已追踪文件：${trackedCount} 个`, `Tracked files: ${trackedCount}`),
		);
		refs.cursorEl.setText(
			tr(
				`同步游标：seq=${this.plugin.syncState.lastSeq}`,
				`Cursor: seq=${this.plugin.syncState.lastSeq}`,
			),
		);

		const rtState = this.plugin.getRealtimeState();
		const rtLabel =
			rtState === "connected"
				? tr("实时推送：已连接", "Realtime: connected")
				: rtState === "connecting"
					? tr("实时推送：连接中", "Realtime: connecting")
					: this.plugin.settings.realtimeSyncEnabled && !this.plugin.settings.autoSyncPaused
						? tr("实时推送：未连接", "Realtime: disconnected")
						: tr("实时推送：已关闭", "Realtime: off");
		refs.rtPillEl.className = `cloud-sync-rt-pill is-${rtState}`;
		refs.rtPillEl.setText(rtLabel);

		refs.lastSyncEl.setText(
			tr(
				`上次同步：${snap.lastSyncAt ? formatLocaleDateTime(snap.lastSyncAt) : "尚未同步"}`,
				`Last synced: ${snap.lastSyncAt ? formatLocaleDateTime(snap.lastSyncAt) : "Never"}`,
			),
		);

		const effectiveStats = snap.lastChangeStats ?? snap.lastStats;
		const effectiveAt = snap.lastChangeAt ?? snap.lastSyncAt;
		if (effectiveStats) {
			const timeTag = effectiveAt
				? tr(`（${formatLogTimestamp(effectiveAt)}）`, ` (${formatLogTimestamp(effectiveAt)})`)
				: "";
			refs.statsLineEl.toggleClass("cloud-sync-hidden", false);
			refs.statsLineEl.setText(
				tr(
					`最近更新${timeTag}：${formatSyncSummaryParts(effectiveStats)}`,
					`Last changes${timeTag}: ${formatSyncSummaryParts(effectiveStats)}`,
				),
			);
		} else {
			refs.statsLineEl.toggleClass("cloud-sync-hidden", true);
		}

		const quota = this.plugin.getCachedQuota();
		if (quota) {
			const sourceLabel =
				quota.source === "cloudflare-api"
					? tr("Cloudflare 官方统计", "Cloudflare metrics")
					: tr("D1 估算", "D1 estimate");
			const stopPct = this.plugin.settings.quotaStopPercent;
			const limitSuffix = stopPct > 0 ? tr(` · 上限 ${stopPct}%`, ` · limit ${stopPct}%`) : "";
			refs.quotaTextEl.setText(
				tr(
					`R2 已用额度：${formatQuotaBytes(quota.usedBytes)} / ${formatQuotaBytes(quota.freeQuotaBytes)}（${quota.usedPercent.toFixed(1)}% · ${quota.objectCount} 个对象 · ${sourceLabel}${limitSuffix}）`,
					`R2 usage: ${formatQuotaBytes(quota.usedBytes)} / ${formatQuotaBytes(quota.freeQuotaBytes)} (${quota.usedPercent.toFixed(1)}% · ${quota.objectCount} objects · ${sourceLabel}${limitSuffix})`,
				),
			);
			const clampedPct = Math.max(0, Math.min(100, quota.usedPercent));
			const fillPct = clampedPct > 0 ? Math.max(1, clampedPct) : 0;
			refs.quotaTrackEl.toggleClass("cloud-sync-hidden", false);
			refs.quotaTrackEl.setAttribute("aria-valuenow", String(Math.round(clampedPct)));
			refs.quotaFillEl.style.width = `${fillPct}%`;
			const isDanger = stopPct > 0 && quota.usedPercent >= stopPct;
			const isWarning = !isDanger && quota.usedPercent >= 80;
			refs.quotaFillEl.toggleClass("is-danger", isDanger);
			refs.quotaFillEl.toggleClass("is-warning", isWarning);
			if (quota.apiError) {
				refs.quotaApiErrEl.toggleClass("cloud-sync-hidden", false);
				refs.quotaApiErrEl.setText(
					tr(
						`官方统计暂不可用（${quota.apiError}），当前显示 D1 估算值。`,
						`Cloudflare metrics unavailable (${quota.apiError}); showing D1 estimate.`,
					),
				);
			} else {
				refs.quotaApiErrEl.toggleClass("cloud-sync-hidden", true);
			}
		} else {
			refs.quotaTextEl.setText(tr("R2 已用额度：尚未获取", "R2 usage: not loaded"));
			refs.quotaTrackEl.toggleClass("cloud-sync-hidden", true);
			refs.quotaApiErrEl.toggleClass("cloud-sync-hidden", true);
		}

		if (snap.lastError) {
			refs.errorBoxEl.toggleClass("cloud-sync-hidden", false);
			const nextErrText = tr(`最近错误：${snap.lastError}`, `Last error: ${snap.lastError}`);
			if (refs.errorBoxEl.textContent !== nextErrText) {
				refs.errorBoxEl.setText(nextErrText);
			}
		} else {
			refs.errorBoxEl.toggleClass("cloud-sync-hidden", true);
		}

		if (snap.logs.length > 0) {
			refs.logBoxEl.toggleClass("cloud-sync-hidden", false);
			const recent = snap.logs.slice(-8);
			const tail = recent[recent.length - 1];
			const logKey = `${locale}|${snap.logs.length}|${tail?.time ?? 0}|${tail?.message ?? ""}`;
			if (logKey !== this.lastStatusLogKey) {
				this.lastStatusLogKey = logKey;
				const prevScrollTop = refs.logBoxEl.scrollTop;
				refs.logBoxEl.empty();
				for (const entry of [...recent].reverse()) {
					const row = refs.logBoxEl.createDiv({ cls: `cloud-sync-log-row is-${entry.level}` });
					row.setText(`[${formatLogTimestamp(entry.time)}] ${entry.message}`);
				}
				if (prevScrollTop > 4) {
					refs.logBoxEl.scrollTop = prevScrollTop;
				}
			}
		} else {
			refs.logBoxEl.toggleClass("cloud-sync-hidden", true);
			if (this.lastStatusLogKey !== "") {
				this.lastStatusLogKey = "";
				refs.logBoxEl.empty();
			}
		}
	}
}
