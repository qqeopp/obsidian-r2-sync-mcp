import { App, Modal, Notice, TFile } from "obsidian";
import { formatBytes } from "./format";
import { formatLocaleDateTime, tr } from "./i18n";
import type ObsidianCloudSyncPlugin from "./main";
import { isMergeableTextFile } from "./merge";
import type { RevisionInfo } from "./sync-engine";

export const MAX_PREVIEW_CHARS = 200_000;
const DEFAULT_DIFF_MAX_CELLS = 200_000;
const DEFAULT_DIFF_CONTEXT_LINES = 3;

export interface DiffLine {
	type: "same" | "add" | "remove" | "info";
	text: string;
	oldLine?: number;
	newLine?: number;
}

/**
 * Compute a compact line-level unified diff from `oldText` (current local) to `newText` (archived revision).
 * Trims common prefix/suffix in O(N) first and bounds LCS DP memory to stay mobile-safe.
 */
export function computeLineDiff(
	oldText: string,
	newText: string,
	options?: { maxCells?: number; contextLines?: number },
): DiffLine[] {
	const maxCells = options?.maxCells ?? DEFAULT_DIFF_MAX_CELLS;
	const contextLines = options?.contextLines ?? DEFAULT_DIFF_CONTEXT_LINES;

	const oldLines = oldText.replace(/\r\n/g, "\n").split("\n");
	const newLines = newText.replace(/\r\n/g, "\n").split("\n");

	let prefix = 0;
	const minLen = Math.min(oldLines.length, newLines.length);
	while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
		prefix++;
	}

	let suffix = 0;
	while (
		suffix < minLen - prefix &&
		oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
	) {
		suffix++;
	}

	const oldMidLen = oldLines.length - prefix - suffix;
	const newMidLen = newLines.length - prefix - suffix;

	if (oldMidLen === 0 && newMidLen === 0) {
		return [];
	}

	const rawOps: DiffLine[] = [];
	for (let i = 0; i < prefix; i++) {
		rawOps.push({ type: "same", text: oldLines[i] ?? "", oldLine: i + 1, newLine: i + 1 });
	}

	if (oldMidLen * newMidLen > maxCells) {
		rawOps.push({
			type: "info",
			text: tr(
				`变更区域较大（本地 ${oldMidLen} 行 → 历史 ${newMidLen} 行），已省略逐行对比，请切换「全文内容」查看。`,
				`Changed region is large (${oldMidLen} local lines → ${newMidLen} revision lines); line diff omitted—switch to Full content.`,
			),
		});
	} else {
		const cols = newMidLen + 1;
		const dp = new Uint32Array((oldMidLen + 1) * cols);
		for (let i = oldMidLen - 1; i >= 0; i--) {
			const oldLine = oldLines[prefix + i];
			const rowOff = i * cols;
			const nextRowOff = (i + 1) * cols;
			for (let j = newMidLen - 1; j >= 0; j--) {
				if (oldLine === newLines[prefix + j]) {
					dp[rowOff + j] = (dp[nextRowOff + j + 1] ?? 0) + 1;
				} else {
					const down = dp[nextRowOff + j] ?? 0;
					const right = dp[rowOff + j + 1] ?? 0;
					dp[rowOff + j] = down >= right ? down : right;
				}
			}
		}

		let i = 0;
		let j = 0;
		while (i < oldMidLen && j < newMidLen) {
			const oldLine = oldLines[prefix + i] ?? "";
			const newLine = newLines[prefix + j] ?? "";
			if (oldLine === newLine) {
				rawOps.push({
					type: "same",
					text: oldLine,
					oldLine: prefix + i + 1,
					newLine: prefix + j + 1,
				});
				i++;
				j++;
			} else if ((dp[(i + 1) * cols + j] ?? 0) >= (dp[i * cols + j + 1] ?? 0)) {
				rawOps.push({ type: "remove", text: oldLine, oldLine: prefix + i + 1 });
				i++;
			} else {
				rawOps.push({ type: "add", text: newLine, newLine: prefix + j + 1 });
				j++;
			}
		}
		while (i < oldMidLen) {
			rawOps.push({ type: "remove", text: oldLines[prefix + i] ?? "", oldLine: prefix + i + 1 });
			i++;
		}
		while (j < newMidLen) {
			rawOps.push({ type: "add", text: newLines[prefix + j] ?? "", newLine: prefix + j + 1 });
			j++;
		}
	}

	for (let s = 0; s < suffix; s++) {
		const oi = oldLines.length - suffix + s;
		const ni = newLines.length - suffix + s;
		rawOps.push({ type: "same", text: oldLines[oi] ?? "", oldLine: oi + 1, newLine: ni + 1 });
	}

	// Collapse long unchanged runs to `contextLines` around changes
	const keep = new Uint8Array(rawOps.length);
	for (let idx = 0; idx < rawOps.length; idx++) {
		if (rawOps[idx]?.type !== "same") {
			const start = Math.max(0, idx - contextLines);
			const end = Math.min(rawOps.length - 1, idx + contextLines);
			for (let k = start; k <= end; k++) {
				keep[k] = 1;
			}
		}
	}

	const collapsed: DiffLine[] = [];
	let skipped = 0;
	for (let idx = 0; idx < rawOps.length; idx++) {
		const op = rawOps[idx];
		if (!op) continue;
		if (keep[idx] === 1) {
			if (skipped > 0) {
				collapsed.push({
					type: "info",
					text: tr(`··· 省略 ${skipped} 行未变动内容 ···`, `... ${skipped} unchanged line(s) ...`),
				});
				skipped = 0;
			}
			collapsed.push(op);
		} else {
			skipped++;
		}
	}
	if (skipped > 0) {
		collapsed.push({
			type: "info",
			text: tr(`··· 省略 ${skipped} 行未变动内容 ···`, `... ${skipped} unchanged line(s) ...`),
		});
	}
	return collapsed;
}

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
	private untrackModal: (() => void) | null = null;
	private errorText: string | null = null;
	private confirmingVersion: number | null = null;
	private previewVersion: number | null = null;
	private previewText: string | null = null;
	private previewLocalText: string | null = null;
	private previewMeta: string | null = null;
	private previewMode: "diff" | "content" = "content";
	private previewExpanded = false;
	private shouldScrollPreview = false;

	constructor(
		app: App,
		private readonly plugin: ObsidianCloudSyncPlugin,
		private readonly filePath: string,
	) {
		super(app);
	}

	onOpen(): void {
		this.closed = false;
		this.untrackModal = this.plugin.trackModal(this);
		this.titleEl.setText(
			tr("Cloudflare R2 Sync · 云端历史版本", "Cloudflare R2 Sync · Cloud revision history"),
		);
		this.render();
		void this.loadRevisions();
	}

	onClose(): void {
		this.closed = true;
		this.untrackModal?.();
		this.untrackModal = null;
		this.contentEl.empty();
	}

	private async loadRevisions(): Promise<void> {
		this.loading = true;
		this.errorText = null;
		this.confirmingVersion = null;
		this.render();
		try {
			const revisions = await this.plugin.listFileRevisions(this.filePath);
			if (this.closed || this.plugin.isUnloaded()) return;
			this.revisions = revisions;
		} catch (err) {
			if (this.closed || this.plugin.isUnloaded()) return;
			this.errorText = err instanceof Error ? err.message : String(err);
		} finally {
			if (!this.closed && !this.plugin.isUnloaded()) {
				this.loading = false;
				this.render();
			}
		}
	}

	private async handlePreview(rev: RevisionInfo): Promise<void> {
		if (this.busy) return;
		this.busy = true;
		this.confirmingVersion = null;
		this.errorText = null;
		this.render();
		try {
			const content = await this.plugin.getRevisionText(this.filePath, rev.version);
			if (this.closed || this.plugin.isUnloaded()) return;
			if (content === null) {
				this.errorText = tr(
					`未在 R2 中找到 v${rev.version} 的归档内容。`,
					`Archived content for v${rev.version} was not found in R2.`,
				);
			} else {
				this.previewVersion = rev.version;
				this.previewText = content;
				this.previewExpanded = false;
				this.shouldScrollPreview = true;
				const revLines = content.split(/\r?\n/).length;
				let localText: string | null = null;
				let localNote = "";
				const abstract = this.app.vault.getAbstractFileByPath(this.filePath);
				if (abstract instanceof TFile) {
					localText = await this.app.vault.cachedRead(abstract);
					if (this.closed || this.plugin.isUnloaded()) return;
				} else if (await this.app.vault.adapter.exists(this.filePath)) {
					localText = await this.app.vault.adapter.read(this.filePath);
					if (this.closed || this.plugin.isUnloaded()) return;
				}
				this.previewLocalText = localText;
				if (localText !== null) {
					const localLines = localText.split(/\r?\n/).length;
					const identical = localText === content;
					this.previewMode = identical ? "content" : "diff";
					localNote = identical
						? tr("（与当前本地文件完全一致）", "(identical to local file)")
						: tr(
								`（当前本地 ${localLines} 行 · 历史 v${rev.version} 共 ${revLines} 行）`,
								`(local ${localLines} lines · v${rev.version} has ${revLines} lines)`,
							);
				} else {
					this.previewMode = "content";
					localNote = tr(
						`（历史 v${rev.version} 共 ${revLines} 行）`,
						`(v${rev.version} has ${revLines} lines)`,
					);
				}
				this.previewMeta = tr(`v${rev.version} 预览 ${localNote}`, `v${rev.version} preview ${localNote}`);
			}
		} catch (err) {
			if (this.closed || this.plugin.isUnloaded()) return;
			this.errorText = err instanceof Error ? err.message : String(err);
		} finally {
			if (!this.closed && !this.plugin.isUnloaded()) {
				this.busy = false;
				this.render();
			}
		}
	}

	private async handleRestore(rev: RevisionInfo): Promise<void> {
		if (this.busy) return;
		this.busy = true;
		this.confirmingVersion = null;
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
			if (this.closed || this.plugin.isUnloaded()) return;
			this.previewVersion = null;
			this.previewText = null;
			this.previewLocalText = null;
			this.previewMeta = null;
			this.previewExpanded = false;
			await this.loadRevisions();
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			new Notice(tr(`恢复失败：${msg}`, `Restore failed: ${msg}`), 8000);
			if (!this.closed && !this.plugin.isUnloaded()) {
				this.errorText = msg;
			}
		} finally {
			if (!this.closed && !this.plugin.isUnloaded()) {
				this.busy = false;
				this.render();
			}
		}
	}

	private render(): void {
		const { contentEl } = this;
		const prevList = contentEl.querySelector(".cloud-sync-rev-list");
		const savedScrollTop = prevList?.instanceOf(HTMLElement) ? prevList.scrollTop : 0;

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
		} else if (this.revisions.length === 0) {
			contentEl.createDiv({
				cls: "cloud-sync-log-empty",
				text: tr("该文件暂无云端历史版本。", "No cloud revisions for this file yet."),
			});
		} else {
			const totalRevBytes = this.revisions.reduce((sum, rev) => sum + rev.size, 0);
			contentEl.createDiv({
				cls: "cloud-sync-rev-meta",
				text: tr(
					`共 ${this.revisions.length} 个云端历史版本（合计 ${formatBytes(totalRevBytes)}）`,
					`${this.revisions.length} cloud revisions (${formatBytes(totalRevBytes)} total)`,
				),
			});
			const canPreviewText = isMergeableTextFile(this.filePath);
			const listEl = contentEl.createDiv({ cls: "cloud-sync-rev-list" });
			for (const rev of this.revisions) {
				const isSelected = this.previewVersion === rev.version;
				const isConfirming = this.confirmingVersion === rev.version;
				const item = listEl.createDiv({
					cls: `cloud-sync-rev-item${isSelected ? " is-selected" : ""}`,
				});
				const info = item.createDiv({ cls: "cloud-sync-rev-info" });
				info.createDiv({
					cls: "cloud-sync-rev-title",
					text: `v${rev.version} · ${formatReason(rev.reason)} · ${formatBytes(rev.size)}`,
				});
				info.createDiv({
					cls: "cloud-sync-rev-meta",
					text: tr(
						`${formatLocaleDateTime(rev.created_at)} · 来源 ${rev.created_by}`,
						`${formatLocaleDateTime(rev.created_at)} · by ${rev.created_by}`,
					),
				});
				if (isConfirming) {
					info.createDiv({
						cls: "cloud-sync-rev-confirm-hint",
						text: tr(
							"确认恢复将覆盖云端与本地未同步的改动。",
							"Restoring will overwrite the cloud file and any unsynced local edits.",
						),
					});
				}

				const btns = item.createDiv({ cls: "cloud-sync-rev-actions" });
				if (isConfirming) {
					const cancelBtn = btns.createEl("button", { text: tr("取消", "Cancel") });
					cancelBtn.disabled = this.busy;
					cancelBtn.addEventListener("click", () => {
						this.confirmingVersion = null;
						this.render();
					});
					const confirmBtn = btns.createEl("button", {
						text: tr("确认恢复", "Confirm restore"),
						cls: "mod-warning",
					});
					confirmBtn.disabled = this.busy;
					confirmBtn.addEventListener("click", () => {
						void this.handleRestore(rev);
					});
				} else {
					if (canPreviewText) {
						const previewBtn = btns.createEl("button", {
							text: isSelected ? tr("预览中", "Viewing") : tr("预览内容", "Preview"),
						});
						previewBtn.disabled = this.busy;
						previewBtn.setAttribute("aria-pressed", String(isSelected));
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
						this.confirmingVersion = rev.version;
						this.render();
					});
				}
			}
			if (savedScrollTop > 0) {
				listEl.scrollTop = savedScrollTop;
			}
		}

		let previewWrapEl: HTMLElement | null = null;
		if (!this.loading && this.previewText !== null && this.previewVersion !== null) {
			previewWrapEl = contentEl.createDiv({ cls: "cloud-sync-rev-preview-wrap" });
			const header = previewWrapEl.createDiv({ cls: "cloud-sync-rev-preview-header" });
			header.createDiv({
				cls: "cloud-sync-rev-preview-title",
				text:
					this.previewMeta ??
					tr(`v${this.previewVersion} 预览`, `v${this.previewVersion} preview`),
			});

			const hasDiffOption =
				this.previewLocalText !== null && this.previewLocalText !== this.previewText;
			if (hasDiffOption) {
				const tabs = header.createDiv({ cls: "cloud-sync-rev-mode-tabs" });
				const diffBtn = tabs.createEl("button", {
					text: tr("对比当前", "Diff vs local"),
					cls: this.previewMode === "diff" ? "is-active" : "",
				});
				diffBtn.setAttribute("aria-pressed", String(this.previewMode === "diff"));
				diffBtn.addEventListener("click", () => {
					this.previewMode = "diff";
					this.render();
				});
				const fullBtn = tabs.createEl("button", {
					text: tr("全文内容", "Full content"),
					cls: this.previewMode === "content" ? "is-active" : "",
				});
				fullBtn.setAttribute("aria-pressed", String(this.previewMode === "content"));
				fullBtn.addEventListener("click", () => {
					this.previewMode = "content";
					this.render();
				});
			}

			if (this.previewMode === "diff" && hasDiffOption && this.previewLocalText !== null) {
				const diffEl = previewWrapEl.createDiv({ cls: "cloud-sync-rev-diff" });
				diffEl.createDiv({
					cls: "cloud-sync-diff-line is-info",
					text: tr(
						`对比：当前本地 (−) → 历史 v${this.previewVersion} (+)`,
						`Diff: current local (-) → v${this.previewVersion} (+)`,
					),
				});
				const diffLines = computeLineDiff(this.previewLocalText, this.previewText);
				for (const line of diffLines) {
					const prefix = line.type === "add" ? "+ " : line.type === "remove" ? "- " : line.type === "same" ? "  " : "";
					diffEl.createDiv({
						cls: `cloud-sync-diff-line is-${line.type}`,
						text: `${prefix}${line.text}`,
					});
				}
			} else {
				const isTruncated = !this.previewExpanded && this.previewText.length > MAX_PREVIEW_CHARS;
				const shownText = isTruncated
					? this.previewText.slice(0, MAX_PREVIEW_CHARS)
					: this.previewText;
				const pre = previewWrapEl.createEl("pre", { cls: "cloud-sync-rev-preview" });
				pre.setText(shownText);
				if (isTruncated) {
					const bar = previewWrapEl.createDiv({ cls: "cloud-sync-rev-truncate-bar" });
					bar.createSpan({
						text: tr(
							`内容较长，当前仅显示前 ${Math.round(MAX_PREVIEW_CHARS / 1000)}K 字符（共 ${this.previewText.length} 字符）。`,
							`Large preview truncated to first ${Math.round(MAX_PREVIEW_CHARS / 1000)}K chars (${this.previewText.length} total).`,
						),
					});
					const expandBtn = bar.createEl("button", {
						text: tr("显示完整内容", "Show full content"),
					});
					expandBtn.addEventListener("click", () => {
						this.previewExpanded = true;
						this.render();
					});
				}
			}
		}

		// Always render footer actions (including Close) even while loading.
		const footer = contentEl.createDiv({ cls: "cloud-sync-settings-actions" });
		const refreshBtn = footer.createEl("button", { text: tr("刷新", "Refresh") });
		refreshBtn.disabled = this.loading || this.busy;
		refreshBtn.addEventListener("click", () => {
			void this.loadRevisions();
		});
		const closeBtn = footer.createEl("button", { text: tr("关闭", "Close") });
		closeBtn.addEventListener("click", () => this.close());

		if (this.shouldScrollPreview && previewWrapEl) {
			this.shouldScrollPreview = false;
			if (typeof previewWrapEl.scrollIntoView === "function") {
				previewWrapEl.scrollIntoView({ behavior: "auto", block: "nearest" });
			}
		}
	}
}
