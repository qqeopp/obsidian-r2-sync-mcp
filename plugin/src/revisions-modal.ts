import { App, Modal, Notice, Setting, TFile } from "obsidian";
import { formatBytes } from "./format";
import { tr } from "./i18n";
import type ObsidianCloudSyncPlugin from "./main";
import { isMergeableTextFile } from "./merge";
import type { RevisionInfo } from "./sync-engine";

function formatReason(reason: string): string {
	if (reason === "overwrite") return tr("覆盖归档", "Overwrite");
	if (reason === "delete") return tr("删除归档", "Delete");
	if (reason === "conflict") return tr("冲突归档", "Conflict");
	return reason || tr("归档", "Archive");
}

export class RevisionHistoryModal extends Modal {
	private revisions: RevisionInfo[] = [];
	private loading = true;
	private busy = false;
	private closed = false;
	private errorText: string | null = null;
	private previewVersion: number | null = null;
	private previewText: string | null = null;
	private previewMeta: string | null = null;

	constructor(
		app: App,
		private readonly plugin: ObsidianCloudSyncPlugin,
		private readonly filePath: string,
	) {
		super(app);
	}

	onOpen(): void {
		this.closed = false;
		this.titleEl.setText(
			tr("Cloudflare R2 Sync · 云端历史版本", "Cloudflare R2 Sync · Cloud revision history"),
		);
		this.render();
		void this.loadRevisions();
	}

	onClose(): void {
		this.closed = true;
		this.contentEl.empty();
	}

	private async loadRevisions(): Promise<void> {
		this.loading = true;
		this.errorText = null;
		this.render();
		try {
			const revisions = await this.plugin.listFileRevisions(this.filePath);
			if (this.closed) return;
			this.revisions = revisions;
		} catch (err) {
			if (this.closed) return;
			this.errorText = err instanceof Error ? err.message : String(err);
		} finally {
			if (!this.closed) {
				this.loading = false;
				this.render();
			}
		}
	}

	private async handlePreview(rev: RevisionInfo): Promise<void> {
		if (this.busy) return;
		this.busy = true;
		this.errorText = null;
		this.render();
		try {
			const content = await this.plugin.getRevisionText(this.filePath, rev.version);
			if (this.closed) return;
			if (content === null) {
				this.errorText = tr(
					`未在 R2 中找到 v${rev.version} 的归档内容。`,
					`Archived content for v${rev.version} was not found in R2.`,
				);
			} else {
				this.previewVersion = rev.version;
				this.previewText = content;
				const revLines = content.split(/\r?\n/).length;
				let localNote = "";
				const abstract = this.app.vault.getAbstractFileByPath(this.filePath);
				if (abstract instanceof TFile) {
					const localText = await this.app.vault.cachedRead(abstract);
					if (this.closed) return;
					const localLines = localText.split(/\r?\n/).length;
					localNote =
						localText === content
							? tr("（与当前本地文件完全一致）", "(identical to local file)")
							: tr(
									`（当前本地 ${localLines} 行 · 历史 v${rev.version} 共 ${revLines} 行）`,
									`(local ${localLines} lines · v${rev.version} has ${revLines} lines)`,
								);
				} else if (await this.app.vault.adapter.exists(this.filePath)) {
					const localText = await this.app.vault.adapter.read(this.filePath);
					if (this.closed) return;
					const localLines = localText.split(/\r?\n/).length;
					localNote =
						localText === content
							? tr("（与当前本地文件完全一致）", "(identical to local file)")
							: tr(
									`（当前本地 ${localLines} 行 · 历史 v${rev.version} 共 ${revLines} 行）`,
									`(local ${localLines} lines · v${rev.version} has ${revLines} lines)`,
								);
				} else {
					localNote = tr(
						`（历史 v${rev.version} 共 ${revLines} 行）`,
						`(v${rev.version} has ${revLines} lines)`,
					);
				}
				this.previewMeta = tr(`v${rev.version} 预览 ${localNote}`, `v${rev.version} preview ${localNote}`);
			}
		} catch (err) {
			if (this.closed) return;
			this.errorText = err instanceof Error ? err.message : String(err);
		} finally {
			if (!this.closed) {
				this.busy = false;
				this.render();
			}
		}
	}

	private async handleRestore(rev: RevisionInfo): Promise<void> {
		if (this.busy) return;
		this.busy = true;
		this.errorText = null;
		this.render();
		try {
			const synced = await this.plugin.restoreFileRevision(this.filePath, rev.version);
			new Notice(
				synced
					? tr(
							`已将 ${this.filePath} 恢复至 v${rev.version} 并同步到云端与本地。`,
							`Restored ${this.filePath} to v${rev.version} and synced.`,
						)
					: tr(
							`云端已将 ${this.filePath} 恢复至 v${rev.version}，但本地拉取未完成，请点击「立即同步」。`,
							`Restored ${this.filePath} to v${rev.version} in cloud, but local sync did not complete; click Sync now.`,
						),
				6000,
			);
			if (this.closed) return;
			this.previewVersion = null;
			this.previewText = null;
			this.previewMeta = null;
			await this.loadRevisions();
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			new Notice(tr(`恢复失败：${msg}`, `Restore failed: ${msg}`), 8000);
			if (!this.closed) {
				this.errorText = msg;
			}
		} finally {
			if (!this.closed) {
				this.busy = false;
				this.render();
			}
		}
	}

	private render(): void {
		const { contentEl } = this;
		contentEl.empty();

		contentEl.createDiv({
			cls: "cloud-sync-progress-text",
			text: tr(`文件：${this.filePath}`, `File: ${this.filePath}`),
		});

		if (this.errorText) {
			contentEl.createDiv({ cls: "cloud-sync-error-box", text: this.errorText });
		}

		if (this.loading) {
			contentEl.createDiv({
				cls: "cloud-sync-log-empty",
				text: tr("正在加载云端历史版本...", "Loading cloud revisions..."),
			});
			return;
		}

		if (this.revisions.length === 0) {
			contentEl.createDiv({
				cls: "cloud-sync-log-empty",
				text: tr(
					"该文件暂无云端历史归档版本（首次上传、10 分钟内同设备连续小改动或大于 25 MB 的附件不会重复归档）。",
					"No cloud revisions for this file yet (initial uploads, small edits from the same device within 10 minutes, or files over 25 MB are not archived).",
				),
			});
		} else {
			const totalRevBytes = this.revisions.reduce((sum, rev) => sum + rev.size, 0);
			contentEl.createDiv({
				cls: "cloud-sync-rev-meta",
				text: tr(
					`共 ${this.revisions.length} 个云端归档（合计 ${formatBytes(totalRevBytes)}；10 分钟内同设备小改动自动合并，保留最多 30 个 / 90 天）`,
					`${this.revisions.length} cloud revisions (${formatBytes(totalRevBytes)} total; same-device micro-edits within 10 min are coalesced, up to 30 / 90 days)`,
				),
			});
			const canPreviewText = isMergeableTextFile(this.filePath);
			const listEl = contentEl.createDiv({ cls: "cloud-sync-rev-list" });
			for (const rev of this.revisions) {
				const item = listEl.createDiv({ cls: "cloud-sync-rev-item" });
				const info = item.createDiv({ cls: "cloud-sync-rev-info" });
				info.createDiv({
					cls: "cloud-sync-rev-title",
					text: `v${rev.version} · ${formatReason(rev.reason)} · ${formatBytes(rev.size)}`,
				});
				info.createDiv({
					cls: "cloud-sync-rev-meta",
					text: tr(
						`${new Date(rev.created_at).toLocaleString()} · 来源 ${rev.created_by}`,
						`${new Date(rev.created_at).toLocaleString()} · by ${rev.created_by}`,
					),
				});

				const btns = item.createDiv({ cls: "cloud-sync-rev-actions" });
				if (canPreviewText) {
					const previewBtn = btns.createEl("button", { text: tr("预览内容", "Preview") });
					previewBtn.disabled = this.busy;
					previewBtn.addEventListener("click", () => {
						void this.handlePreview(rev);
					});
				}
				const restoreBtn = btns.createEl("button", {
					text: tr("恢复此版本", "Restore"),
					cls: "mod-cta",
				});
				restoreBtn.disabled = this.busy;
				restoreBtn.addEventListener("click", () => {
					void this.handleRestore(rev);
				});
			}
		}

		if (this.previewText !== null && this.previewVersion !== null) {
			new Setting(contentEl)
				.setName(this.previewMeta ?? tr(`v${this.previewVersion} 预览`, `v${this.previewVersion} preview`))
				.setHeading();
			const pre = contentEl.createEl("pre", { cls: "cloud-sync-rev-preview" });
			pre.setText(this.previewText);
		}

		const footer = contentEl.createDiv({ cls: "cloud-sync-settings-actions" });
		const refreshBtn = footer.createEl("button", { text: tr("刷新", "Refresh") });
		refreshBtn.disabled = this.loading || this.busy;
		refreshBtn.addEventListener("click", () => {
			void this.loadRevisions();
		});
		const closeBtn = footer.createEl("button", { text: tr("关闭", "Close") });
		closeBtn.addEventListener("click", () => this.close());
	}
}
