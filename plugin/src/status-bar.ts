import { setIcon } from "obsidian";
import type { R2UsageInfo } from "./api-client";
import { formatClock, formatPhaseLabel, formatQuotaBytes } from "./format";
import { tr } from "./i18n";
import type { SyncRunSnapshot } from "./main";
import type { RealtimeState } from "./realtime";

export interface StatusBarViewState {
	snapshot: SyncRunSnapshot;
	trackedCount: number;
	autoSyncPaused: boolean;
	realtimeSyncEnabled: boolean;
	realtimeState: RealtimeState;
	lastQuota: R2UsageInfo | null;
	quotaStopPercent: number;
	quotaLimitReached: boolean;
}

export class StatusBarController {
	private readonly iconEl: HTMLElement;
	private readonly textEl: HTMLElement;
	private lastIcon = "";
	private reminderUntil = 0;
	private reminderTimer: number | null = null;
	private destroyed = false;

	constructor(
		private readonly el: HTMLElement,
		private readonly onActivate: () => void,
		private readonly onReminderExpired: () => void,
	) {
		el.addClass("cloud-sync-status");
		el.addClass("mod-clickable");
		el.setAttribute("role", "button");
		el.tabIndex = 0;
		this.iconEl = el.createSpan({
			cls: "cloud-sync-status-icon",
			attr: { "aria-hidden": "true" },
		});
		this.textEl = el.createSpan({ cls: "cloud-sync-status-text" });
		el.onClickEvent(() => {
			if (!this.destroyed) {
				this.onActivate();
			}
		});
		el.addEventListener("keydown", (evt: KeyboardEvent) => {
			if (this.destroyed) return;
			if (evt.key === "Enter" || evt.key === " ") {
				evt.preventDefault();
				this.onActivate();
			}
		});
	}

	flashQuotaReminder(hasQuota: boolean): void {
		if (this.destroyed || !hasQuota) return;
		this.reminderUntil = Date.now() + 8000;
		if (this.reminderTimer !== null) {
			window.clearTimeout(this.reminderTimer);
		}
		this.reminderTimer = window.setTimeout(() => {
			this.reminderTimer = null;
			this.reminderUntil = 0;
			if (!this.destroyed) {
				this.onReminderExpired();
			}
		}, 8200);
	}

	destroy(): void {
		this.destroyed = true;
		this.reminderUntil = 0;
		if (this.reminderTimer !== null) {
			window.clearTimeout(this.reminderTimer);
			this.reminderTimer = null;
		}
	}

	private setStatusIcon(name: string, spinning = false): void {
		if (this.lastIcon !== name) {
			this.iconEl.empty();
			setIcon(this.iconEl, name);
			this.lastIcon = name;
		}
		this.iconEl.toggleClass("is-spinning", spinning);
	}

	refresh(state: StatusBarViewState): void {
		if (this.destroyed) return;
		const { snapshot: snap, trackedCount, lastQuota } = state;

		if (snap.status === "syncing") {
			this.setStatusIcon("refresh-cw", true);
			this.textEl.setText(tr("同步中...", "Syncing..."));

			const phaseText = formatPhaseLabel(snap.phase);
			const countText = snap.total > 0 ? ` (${snap.current}/${snap.total})` : "";
			const chunkText = snap.chunkTotal
				? tr(
						` · 分片 ${snap.chunkCurrent ?? 0}/${snap.chunkTotal}`,
						` · chunk ${snap.chunkCurrent ?? 0}/${snap.chunkTotal}`,
					)
				: "";
			this.el.setAttribute(
				"aria-label",
				tr(`正在${phaseText}${countText}${chunkText}`, `${phaseText}${countText}${chunkText}`),
			);
			return;
		}

		if (snap.status === "error" || snap.status === "partial_error") {
			this.setStatusIcon("alert-triangle", false);
			this.textEl.setText(tr("同步异常", "Sync error"));
			this.el.setAttribute(
				"aria-label",
				snap.lastError ||
					tr(
						`存在 ${snap.lastStats?.errors.length ?? 0} 个文件同步失败，点击查看详情`,
						`${snap.lastStats?.errors.length ?? 0} file(s) failed to sync; click for details`,
					),
			);
			return;
		}

		if (state.autoSyncPaused) {
			this.setStatusIcon("pause", false);
			this.textEl.setText(tr("已暂停", "Paused"));
			this.el.setAttribute(
				"aria-label",
				tr(
					`自动同步已暂停 | 已追踪 ${trackedCount} 个文件（点击立即手动同步）`,
					`Auto-sync paused | ${trackedCount} tracked files (click to sync now)`,
				),
			);
			return;
		}

		if (state.quotaLimitReached && lastQuota) {
			this.setStatusIcon("alert-triangle", false);
			this.textEl.setText(
				tr(
					`R2 额度上限 (${lastQuota.usedPercent.toFixed(0)}%)`,
					`R2 quota (${lastQuota.usedPercent.toFixed(0)}%)`,
				),
			);
			this.el.setAttribute(
				"aria-label",
				tr(
					`R2 已用 ${formatQuotaBytes(lastQuota.usedBytes)} / ${formatQuotaBytes(lastQuota.freeQuotaBytes)}，已达到暂停上限 ${state.quotaStopPercent}%（点击重新检查并同步）`,
					`R2 usage ${formatQuotaBytes(lastQuota.usedBytes)} / ${formatQuotaBytes(lastQuota.freeQuotaBytes)}, reached ${state.quotaStopPercent}% limit (click to recheck and sync)`,
				),
			);
			return;
		}

		if (snap.lastSyncAt) {
			const s = snap.lastStats;
			const rtSuffix = state.realtimeSyncEnabled
				? tr(
						` | 实时推送: ${state.realtimeState === "connected" ? "已连接" : state.realtimeState === "connecting" ? "连接中" : "未连接"}`,
						` | Realtime: ${state.realtimeState === "connected" ? "connected" : state.realtimeState === "connecting" ? "connecting" : "disconnected"}`,
					)
				: "";
			const quotaSuffix = lastQuota
				? ` | R2: ${formatQuotaBytes(lastQuota.usedBytes)}/${formatQuotaBytes(lastQuota.freeQuotaBytes)} (${lastQuota.usedPercent.toFixed(1)}%)`
				: "";
			this.setStatusIcon("cloud", false);
			if (Date.now() < this.reminderUntil && lastQuota) {
				this.textEl.setText(
					tr(
						`已同步 · R2 ${lastQuota.usedPercent.toFixed(1)}%`,
						`Synced · R2 ${lastQuota.usedPercent.toFixed(1)}%`,
					),
				);
			} else {
				this.textEl.setText(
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
			this.el.setAttribute("aria-label", detail);
			return;
		}

		this.setStatusIcon("cloud", false);
		this.textEl.setText(tr("云同步", "R2 sync"));
		this.el.setAttribute("aria-label", tr("点击立即同步", "Click to sync now"));
	}
}
