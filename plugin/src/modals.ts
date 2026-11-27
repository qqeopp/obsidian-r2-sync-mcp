import { App, Modal, Setting } from "obsidian";
import { formatLogTimestamp, formatPhaseLabel, formatSyncSummaryParts } from "./format";
import { tr } from "./i18n";
import type ObsidianCloudSyncPlugin from "./main";
import type { MassDeleteGuardError } from "./sync-engine";

export class SyncStatusModal extends Modal {
	private unsubscribe: (() => void) | null = null;

	constructor(
		app: App,
		private readonly plugin: ObsidianCloudSyncPlugin,
	) {
		super(app);
	}

	onOpen(): void {
		this.titleEl.setText(
			tr("Cloudflare R2 Sync · 同步状态与日志", "Cloudflare R2 Sync · Status & logs"),
		);
		this.render();
		this.unsubscribe = this.plugin.subscribeStatus(() => {
			this.render();
		});
	}

	onClose(): void {
		if (this.unsubscribe) {
			this.unsubscribe();
			this.unsubscribe = null;
		}
		this.contentEl.empty();
	}

	private render(): void {
		const { contentEl } = this;
		contentEl.empty();
		const snap = this.plugin.getStatusSnapshot();
		const trackedCount = Object.keys(this.plugin.syncState.syncedFiles).length;

		const metaEl = contentEl.createDiv({ cls: "cloud-sync-modal-summary" });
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
		metaEl.createDiv({
			text: `${tr("当前状态：", "Status: ")}${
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
		});
		metaEl.createDiv({
			text: tr(
				`本地已追踪文件：${trackedCount} 个 · 远端游标 seq=${this.plugin.syncState.lastSeq}`,
				`Tracked files: ${trackedCount} · Remote cursor seq=${this.plugin.syncState.lastSeq}`,
			),
		});
		const rtState = this.plugin.getRealtimeState();
		const rtText =
			rtState === "connected"
				? tr("已连接", "Connected")
				: rtState === "connecting"
					? tr("连接中", "Connecting")
					: this.plugin.settings.realtimeSyncEnabled && !this.plugin.settings.autoSyncPaused
						? tr("未连接（将自动重连）", "Disconnected (auto-reconnecting)")
						: tr("已关闭", "Disabled");
		metaEl.createDiv({
			text: tr(`实时推送 (WebSocket)：${rtText}`, `Realtime push (WebSocket): ${rtText}`),
		});
		metaEl.createDiv({
			text: tr(
				`上次同步时间：${snap.lastSyncAt ? new Date(snap.lastSyncAt).toLocaleString() : "尚未同步"}`,
				`Last synced: ${snap.lastSyncAt ? new Date(snap.lastSyncAt).toLocaleString() : "Never"}`,
			),
		});

		const effectiveStats = snap.lastChangeStats ?? snap.lastStats;
		if (effectiveStats) {
			const s = effectiveStats;
			const tag = snap.lastChangeAt
				? tr(`（${formatLogTimestamp(snap.lastChangeAt)}）`, ` (${formatLogTimestamp(snap.lastChangeAt)})`)
				: "";
			metaEl.createDiv({
				text: tr(
					`最近更新${tag}：${formatSyncSummaryParts(s)}`,
					`Last changes${tag}: ${formatSyncSummaryParts(s)}`,
				),
			});
		}

		if (snap.lastError) {
			const errBox = contentEl.createDiv({ cls: "cloud-sync-error-box" });
			errBox.setText(tr(`最近错误：${snap.lastError}`, `Last error: ${snap.lastError}`));
		}

		if (snap.lastStats && snap.lastStats.errors.length > 0) {
			const errList = contentEl.createDiv({ cls: "cloud-sync-error-box" });
			errList.createEl("strong", { text: tr("单文件错误明细：", "Per-file errors:") });
			const ul = errList.createEl("ul");
			for (const e of snap.lastStats.errors) {
				ul.createEl("li", { text: `${e.path}: ${e.message}` });
			}
		}

		new Setting(contentEl).setName(tr("最近同步日志", "Recent sync logs")).setHeading();
		const logBox = contentEl.createDiv({ cls: "cloud-sync-log-box" });
		if (snap.logs.length === 0) {
			logBox.createDiv({
				cls: "cloud-sync-log-empty",
				text: tr("暂无日志记录。", "No log entries yet."),
			});
		} else {
			for (const entry of [...snap.logs].reverse()) {
				const row = logBox.createDiv({ cls: `cloud-sync-log-row is-${entry.level}` });
				row.setText(`[${formatLogTimestamp(entry.time)}] ${entry.message}`);
			}
		}

		const btnRow = contentEl.createDiv({ cls: "cloud-sync-settings-actions" });
		const syncBtn = btnRow.createEl("button", {
			text: this.plugin.isSyncing() ? tr("同步中...", "Syncing...") : tr("立即同步", "Sync now"),
			cls: "mod-cta",
		});
		syncBtn.disabled = this.plugin.isSyncing();
		syncBtn.addEventListener("click", () => {
			void this.plugin.triggerSync(true);
		});

		const clearBtn = btnRow.createEl("button", { text: tr("清空日志", "Clear logs") });
		clearBtn.disabled = snap.logs.length === 0;
		clearBtn.addEventListener("click", () => {
			this.plugin.clearLogs();
		});

		const closeBtn = btnRow.createEl("button", { text: tr("关闭", "Close") });
		closeBtn.addEventListener("click", () => this.close());
	}
}

export class MassDeleteConfirmModal extends Modal {
	constructor(
		app: App,
		private readonly plugin: ObsidianCloudSyncPlugin,
		private readonly guard: MassDeleteGuardError,
	) {
		super(app);
	}

	onOpen(): void {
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

		contentEl.createEl("p", { text: this.guard.message });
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
			const ul = listWrap.createEl("ul");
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
	}

	private async confirmAndProceed(
		proceedBtn: HTMLButtonElement,
		keepPausedBtn: HTMLButtonElement,
		guardCheckbox: HTMLInputElement,
	): Promise<void> {
		proceedBtn.disabled = true;
		keepPausedBtn.disabled = true;
		guardCheckbox.disabled = true;
		proceedBtn.setText(tr("正在执行同步...", "Running sync..."));

		this.close();
		// Keep autoSyncPaused=true until the mass-delete sync finishes cleanly.
		const completed = await this.plugin.triggerSync(true, "manual", { allowMassDelete: true });
		if (completed && !this.plugin.isUnloaded()) {
			await this.plugin.setAutoSyncPaused(false);
		}
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
