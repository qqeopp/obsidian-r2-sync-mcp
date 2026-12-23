import { App, Modal, Notice, Setting } from "obsidian";
import { formatLogTimestamp, formatPhaseLabel, formatSyncSummaryParts } from "./format";
import { formatLocaleDateTime, getLocale, tr } from "./i18n";
import type ObsidianCloudSyncPlugin from "./main";
import type { MassDeleteGuardError } from "./sync-engine";

export class SyncStatusModal extends Modal {
	private unsubscribe: (() => void) | null = null;
	private untrackModal: (() => void) | null = null;
	private statusLineEl: HTMLElement | null = null;
	private trackedLineEl: HTMLElement | null = null;
	private realtimeLineEl: HTMLElement | null = null;
	private lastSyncLineEl: HTMLElement | null = null;
	private lastChangesLineEl: HTMLElement | null = null;
	private errorsWrapEl: HTMLElement | null = null;
	private logBoxEl: HTMLElement | null = null;
	private syncBtnEl: HTMLButtonElement | null = null;
	private clearBtnEl: HTMLButtonElement | null = null;
	private lastErrorKey = "";
	private lastLogKey = "";

	constructor(
		app: App,
		private readonly plugin: ObsidianCloudSyncPlugin,
	) {
		super(app);
	}

	onOpen(): void {
		this.untrackModal = this.plugin.trackModal(this);
		this.titleEl.setText(
			tr("Cloudflare R2 Sync · 同步状态与日志", "Cloudflare R2 Sync · Status and logs"),
		);
		this.buildLayout();
		this.update();
		this.unsubscribe = this.plugin.subscribeStatus(() => {
			this.update();
		});
	}

	onClose(): void {
		if (this.unsubscribe) {
			this.unsubscribe();
			this.unsubscribe = null;
		}
		this.untrackModal?.();
		this.untrackModal = null;
		this.statusLineEl = null;
		this.trackedLineEl = null;
		this.realtimeLineEl = null;
		this.lastSyncLineEl = null;
		this.lastChangesLineEl = null;
		this.errorsWrapEl = null;
		this.logBoxEl = null;
		this.syncBtnEl = null;
		this.clearBtnEl = null;
		this.lastErrorKey = "";
		this.lastLogKey = "";
		this.contentEl.empty();
	}

	private buildLayout(): void {
		const { contentEl } = this;
		contentEl.empty();

		const metaEl = contentEl.createDiv({ cls: "cloud-sync-modal-summary" });
		this.statusLineEl = metaEl.createDiv();
		this.trackedLineEl = metaEl.createDiv();
		this.realtimeLineEl = metaEl.createDiv();
		this.lastSyncLineEl = metaEl.createDiv();
		this.lastChangesLineEl = metaEl.createDiv();

		this.errorsWrapEl = contentEl.createDiv();

		new Setting(contentEl).setName(tr("最近同步日志", "Recent sync logs")).setHeading();
		this.logBoxEl = contentEl.createDiv({ cls: "cloud-sync-log-box" });

		const btnRow = contentEl.createDiv({ cls: "cloud-sync-settings-actions" });
		this.syncBtnEl = btnRow.createEl("button", {
			text: tr("立即同步", "Sync now"),
			cls: "mod-cta",
		});
		this.syncBtnEl.addEventListener("click", () => {
			void this.plugin.triggerSync(true);
		});

		this.clearBtnEl = btnRow.createEl("button", { text: tr("清空日志", "Clear logs") });
		this.clearBtnEl.addEventListener("click", () => {
			this.plugin.clearLogs();
		});

		const closeBtn = btnRow.createEl("button", { text: tr("关闭", "Close") });
		closeBtn.addEventListener("click", () => this.close());
	}

	private update(): void {
		if (!this.statusLineEl || !this.logBoxEl) return;
		const snap = this.plugin.getStatusSnapshot();
		const trackedCount = Object.keys(this.plugin.syncState.syncedFiles).length;
		const locale = getLocale();

		const chunkSuffix =
			snap.status === "syncing" && snap.chunkTotal
				? tr(
						` · 分片 ${snap.chunkCurrent ?? 0}/${snap.chunkTotal}`,
						` · chunk ${snap.chunkCurrent ?? 0}/${snap.chunkTotal}`,
					)
				: "";
		const pauseSuffix = this.plugin.settings.autoSyncPaused
			? tr("（自动同步已暂停）", " (auto-sync paused)")
			: "";
		this.statusLineEl.setText(
			`${tr("当前状态：", "Status: ")}${
				snap.status === "syncing"
					? tr(
							`正在${formatPhaseLabel(snap.phase)} (${snap.current}/${snap.total}${chunkSuffix})`,
							`${formatPhaseLabel(snap.phase)} (${snap.current}/${snap.total}${chunkSuffix})`,
						)
					: snap.status === "error"
						? tr("同步失败", "Sync failed")
						: snap.status === "partial_error"
							? tr("部分文件失败", "Completed with errors")
							: snap.status === "success"
								? tr("同步正常", "Up to date")
								: tr("空闲", "Idle")
			}${pauseSuffix}`,
		);

		this.trackedLineEl?.setText(
			tr(
				`本地已追踪文件：${trackedCount} 个 · 远端游标 seq=${this.plugin.syncState.lastSeq}`,
				`Tracked files: ${trackedCount} · Remote cursor seq=${this.plugin.syncState.lastSeq}`,
			),
		);

		const rtState = this.plugin.getRealtimeState();
		const rtText =
			rtState === "connected"
				? tr("已连接", "Connected")
				: rtState === "connecting"
					? tr("连接中", "Connecting")
					: this.plugin.settings.realtimeSyncEnabled && !this.plugin.settings.autoSyncPaused
						? tr("未连接（将自动重连）", "Disconnected (auto-reconnecting)")
						: tr("已关闭", "Disabled");
		this.realtimeLineEl?.setText(
			tr(`实时推送 (WebSocket)：${rtText}`, `Realtime push (WebSocket): ${rtText}`),
		);

		this.lastSyncLineEl?.setText(
			tr(
				`上次同步时间：${snap.lastSyncAt ? formatLocaleDateTime(snap.lastSyncAt) : "尚未同步"}`,
				`Last synced: ${snap.lastSyncAt ? formatLocaleDateTime(snap.lastSyncAt) : "Never"}`,
			),
		);

		const effectiveStats = snap.lastChangeStats ?? snap.lastStats;
		if (this.lastChangesLineEl) {
			if (effectiveStats) {
				const tag = snap.lastChangeAt
					? tr(
							`（${formatLogTimestamp(snap.lastChangeAt)}）`,
							` (${formatLogTimestamp(snap.lastChangeAt)})`,
						)
					: "";
				this.lastChangesLineEl.toggleClass("cloud-sync-hidden", false);
				this.lastChangesLineEl.setText(
					tr(
						`最近更新${tag}：${formatSyncSummaryParts(effectiveStats)}`,
						`Last changes${tag}: ${formatSyncSummaryParts(effectiveStats)}`,
					),
				);
			} else {
				this.lastChangesLineEl.toggleClass("cloud-sync-hidden", true);
			}
		}

		// Patch error boxes only when error payload changes so text selection stays intact.
		if (this.errorsWrapEl) {
			const fileErrors = snap.lastStats?.errors ?? [];
			const errKey = JSON.stringify([locale, snap.lastError, fileErrors]);
			if (errKey !== this.lastErrorKey) {
				this.lastErrorKey = errKey;
				this.errorsWrapEl.empty();
				if (snap.lastError) {
					const errBox = this.errorsWrapEl.createDiv({ cls: "cloud-sync-error-box" });
					errBox.setText(tr(`最近错误：${snap.lastError}`, `Last error: ${snap.lastError}`));
				}
				if (fileErrors.length > 0) {
					const errList = this.errorsWrapEl.createDiv({ cls: "cloud-sync-error-box" });
					errList.createEl("strong", { text: tr("单文件错误明细：", "Per-file errors:") });
					const ul = errList.createEl("ul", { cls: "cloud-sync-error-list" });
					for (const e of fileErrors) {
						ul.createEl("li", { text: `${e.path}: ${e.message}` });
					}
				}
			}
		}

		// Patch log rows only when logs change, preserving scroll position.
		const lastEntry = snap.logs[snap.logs.length - 1];
		const logKey = `${locale}|${snap.logs.length}|${lastEntry?.time ?? 0}|${lastEntry?.level ?? ""}|${lastEntry?.message ?? ""}`;
		if (logKey !== this.lastLogKey) {
			this.lastLogKey = logKey;
			const prevScrollTop = this.logBoxEl.scrollTop;
			this.logBoxEl.empty();
			if (snap.logs.length === 0) {
				this.logBoxEl.createDiv({
					cls: "cloud-sync-log-empty",
					text: tr("暂无日志记录。", "No log entries yet."),
				});
			} else {
				for (const entry of [...snap.logs].reverse()) {
					const row = this.logBoxEl.createDiv({ cls: `cloud-sync-log-row is-${entry.level}` });
					row.setText(`[${formatLogTimestamp(entry.time)}] ${entry.message}`);
				}
			}
			if (prevScrollTop > 4) {
				this.logBoxEl.scrollTop = prevScrollTop;
			}
		}

		if (this.syncBtnEl) {
			const syncing = this.plugin.isSyncing();
			const updating = this.plugin.getUpdateState().updating;
			this.syncBtnEl.disabled = syncing || updating;
			this.syncBtnEl.setText(syncing ? tr("同步中...", "Syncing...") : tr("立即同步", "Sync now"));
		}

		if (this.clearBtnEl) {
			this.clearBtnEl.disabled = snap.logs.length === 0;
		}
	}
}

export class MassDeleteConfirmModal extends Modal {
	private untrackModal: (() => void) | null = null;

	constructor(
		app: App,
		private readonly plugin: ObsidianCloudSyncPlugin,
		private readonly guard: MassDeleteGuardError,
		private readonly onClosed?: () => void,
	) {
		super(app);
	}

	onOpen(): void {
		this.untrackModal = this.plugin.trackModal(this);
		this.titleEl.setText(
			tr(
				"Cloudflare R2 Sync · 批量删除保护已暂停自动同步",
				"Cloudflare R2 Sync · Mass-delete guard paused auto-sync",
			),
		);
		const { contentEl } = this;
		contentEl.empty();

		const ratioPct =
			this.guard.trackedCount > 0
				? Math.round((this.guard.deleteCount / this.guard.trackedCount) * 100)
				: 100;

		contentEl.createDiv({
			cls: "cloud-sync-error-box",
			text: tr(
				`警告：本次将删除 ${this.guard.deleteCount} 个文件（占已追踪 ${this.guard.trackedCount} 个文件的 ${ratioPct}%）。确认执行前，自动同步与实时推送将保持暂停。`,
				`Warning: ${this.guard.deleteCount} files will be deleted (${ratioPct}% of ${this.guard.trackedCount} tracked files). Auto-sync and realtime push stay paused until you confirm.`,
			),
		});

		const targetNote =
			this.guard.direction === "remote"
				? tr(
						"来源：云端同步指令将删除以上比例的本地文件。",
						"Source: remote changes would delete this share of local files.",
					)
				: tr(
						"来源：本地缺失以上比例的已追踪文件，继续同步将删除云端对应文件。",
						"Source: this share of tracked files is missing locally; continuing will delete them in the cloud.",
					);
		contentEl.createDiv({ cls: "cloud-sync-progress-text", text: targetNote });

		if (this.guard.samplePaths.length > 0) {
			const listWrap = contentEl.createDiv({ cls: "cloud-sync-error-box" });
			listWrap.createEl("strong", { text: tr("受影响文件示例：", "Sample affected files:") });
			const ul = listWrap.createEl("ul", { cls: "cloud-sync-error-list" });
			for (const p of this.guard.samplePaths) {
				ul.createEl("li", { text: p });
			}
		}

		const guardLabel = contentEl.createEl("label", { cls: "cloud-sync-confirm-guard" });
		const guardCheckbox = guardLabel.createEl("input", { type: "checkbox" });
		guardLabel.createSpan({
			text: tr(
				`我已知晓并确认继续删除这 ${this.guard.deleteCount} 个文件`,
				`I understand and confirm deleting these ${this.guard.deleteCount} files`,
			),
		});

		const btnRow = contentEl.createDiv({ cls: "cloud-sync-settings-actions" });
		const keepPausedBtn = btnRow.createEl("button", {
			text: tr("保持暂停先检查", "Keep paused"),
			cls: "mod-cta",
		});
		keepPausedBtn.addEventListener("click", () => this.close());

		const proceedBtn = btnRow.createEl("button", {
			text: tr(
				`确认删除 ${this.guard.deleteCount} 个文件并继续`,
				`Confirm deleting ${this.guard.deleteCount} files`,
			),
			cls: "mod-warning",
		});
		proceedBtn.disabled = true;

		guardCheckbox.addEventListener("change", () => {
			proceedBtn.disabled = !guardCheckbox.checked;
		});

		proceedBtn.addEventListener("click", () => {
			if (!guardCheckbox.checked) return;
			void this.confirmAndProceed(proceedBtn, keepPausedBtn, guardCheckbox);
		});

		keepPausedBtn.focus();
	}

	private async confirmAndProceed(
		proceedBtn: HTMLButtonElement,
		keepPausedBtn: HTMLButtonElement,
		guardCheckbox: HTMLInputElement,
	): Promise<void> {
		proceedBtn.disabled = true;
		keepPausedBtn.disabled = true;
		guardCheckbox.disabled = true;
		this.close();
		// Keep autoSyncPaused=true until the mass-delete sync finishes cleanly.
		const completed = await this.plugin.triggerSync(true, "manual", { allowMassDelete: true });
		if (this.plugin.isUnloaded()) return;
		if (completed) {
			await this.plugin.setAutoSyncPaused(false);
			new Notice(
				tr("批量删除同步已完成，已自动恢复自动同步。", "Mass-delete sync finished; auto-sync resumed."),
				5000,
			);
		} else {
			new Notice(
				tr(
					"同步未完全成功，自动同步将继续保持暂停以便检查。",
					"Sync did not finish cleanly; auto-sync remains paused for safety.",
				),
				6000,
			);
		}
	}

	onClose(): void {
		this.untrackModal?.();
		this.untrackModal = null;
		this.onClosed?.();
		this.contentEl.empty();
	}
}
