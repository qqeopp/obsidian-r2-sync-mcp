import { setIcon } from "obsidian";
import { formatLargeTransferParts } from "./format";
import { tr } from "./i18n";
import type { SyncTransferEvent } from "./sync-engine";

export const LARGE_TRANSFER_SHOW_DELAY_MS = 400;
export const LARGE_TRANSFER_HIDE_CLEANUP_MS = 250;

interface ActiveLargeTransfer {
	direction: "upload" | "download";
	path: string;
	sizeBytes: number;
	chunkCurrent?: number;
	chunkTotal?: number;
}

export interface LargeTransferPillHost {
	getThresholdMB: () => number;
	isUnloaded: () => boolean;
	onOpenStatus: () => void;
	getTargetDocument?: () => Document | null | undefined;
}

export class LargeTransferPillController {
	private pillEl: HTMLElement | null = null;
	private liveRegionEl: HTMLElement | null = null;
	private btnEl: HTMLButtonElement | null = null;
	private dirEl: HTMLElement | null = null;
	private nameEl: HTMLElement | null = null;
	private metaEl: HTMLElement | null = null;
	private activeTransfers = new Map<string, ActiveLargeTransfer>();
	private showTimer: number | null = null;
	private hideTimer: number | null = null;
	private visible = false;
	private lastAnnouncedKey = "";

	constructor(private readonly host: LargeTransferPillHost) {}

	isVisible(): boolean {
		return this.visible;
	}

	getActiveCount(): number {
		return this.activeTransfers.size;
	}

	handleEvent(ev: SyncTransferEvent, manual: boolean): void {
		if (this.host.isUnloaded() || manual) return;
		const thresholdMB = this.host.getThresholdMB();
		const thresholdBytes = thresholdMB > 0 ? Math.round(thresholdMB * 1024 * 1024) : 0;
		const key = `${ev.direction}:${ev.path}`;

		if (ev.state === "end") {
			if (!this.activeTransfers.delete(key)) return;
			if (this.activeTransfers.size > 0) {
				if (this.visible) {
					this.render();
				}
			} else {
				this.hide();
			}
			return;
		}

		if (thresholdBytes <= 0 || ev.sizeBytes < thresholdBytes) {
			return;
		}

		const existing = this.activeTransfers.get(key);
		if (ev.state === "start" || !existing) {
			this.activeTransfers.set(key, {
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

		if (this.visible) {
			this.render();
		} else if (this.showTimer === null) {
			this.showTimer = window.setTimeout(() => {
				this.showTimer = null;
				if (!this.host.isUnloaded() && this.activeTransfers.size > 0) {
					this.render();
				}
			}, LARGE_TRANSFER_SHOW_DELAY_MS);
		}
	}

	refreshThreshold(): void {
		const thresholdMB = this.host.getThresholdMB();
		const thresholdBytes = thresholdMB > 0 ? Math.round(thresholdMB * 1024 * 1024) : 0;
		if (thresholdBytes <= 0) {
			this.hide();
			return;
		}
		for (const [key, entry] of this.activeTransfers.entries()) {
			if (entry.sizeBytes < thresholdBytes) {
				this.activeTransfers.delete(key);
			}
		}
		if (this.activeTransfers.size === 0) {
			this.hide();
		} else if (this.visible) {
			this.render();
		}
	}

	hide(): void {
		this.activeTransfers.clear();
		this.lastAnnouncedKey = "";
		if (this.showTimer !== null) {
			window.clearTimeout(this.showTimer);
			this.showTimer = null;
		}
		this.visible = false;
		if (this.btnEl) {
			this.btnEl.disabled = true;
		}
		if (this.liveRegionEl) {
			this.liveRegionEl.setText("");
		}
		if (this.pillEl) {
			this.pillEl.toggleClass("is-visible", false);
			if (this.hideTimer !== null) {
				window.clearTimeout(this.hideTimer);
			}
			this.hideTimer = window.setTimeout(() => {
				this.hideTimer = null;
				if (!this.visible) {
					this.removeElements();
				}
			}, LARGE_TRANSFER_HIDE_CLEANUP_MS);
		}
	}

	destroy(): void {
		this.activeTransfers.clear();
		this.lastAnnouncedKey = "";
		if (this.showTimer !== null) {
			window.clearTimeout(this.showTimer);
			this.showTimer = null;
		}
		if (this.hideTimer !== null) {
			window.clearTimeout(this.hideTimer);
			this.hideTimer = null;
		}
		this.visible = false;
		this.removeElements();
	}

	private removeElements(): void {
		this.pillEl?.remove();
		this.pillEl = null;
		this.liveRegionEl = null;
		this.btnEl = null;
		this.dirEl = null;
		this.nameEl = null;
		this.metaEl = null;
	}

	private ensureElement(): boolean {
		const targetDoc = this.host.getTargetDocument?.() ?? activeDocument;
		if (!targetDoc?.body) {
			return false;
		}
		if (
			this.pillEl &&
			this.pillEl.isConnected &&
			this.pillEl.ownerDocument === targetDoc
		) {
			return false;
		}
		this.pillEl?.remove();
		const pill = targetDoc.body.createDiv({
			cls: "cloud-sync-transfer-pill",
		});
		// Dedicated per-file live region prevents chunk updates from flooding screen readers.
		this.liveRegionEl = pill.createSpan({
			cls: "cloud-sync-sr-only",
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
		const iconEl = btn.createSpan({
			cls: "cloud-sync-transfer-pill-icon is-spinning",
			attr: { "aria-hidden": "true" },
		});
		setIcon(iconEl, "refresh-cw");
		this.dirEl = btn.createSpan({
			cls: "cloud-sync-transfer-pill-dir",
			attr: { "aria-hidden": "true" },
		});
		this.nameEl = btn.createSpan({ cls: "cloud-sync-transfer-pill-name" });
		this.metaEl = btn.createSpan({ cls: "cloud-sync-transfer-pill-meta" });
		btn.addEventListener("click", () => {
			if (!this.host.isUnloaded()) {
				this.host.onOpenStatus();
			}
		});
		this.pillEl = pill;
		this.btnEl = btn;
		return true;
	}

	private render(): void {
		if (this.host.isUnloaded()) return;
		const firstEntry = this.activeTransfers.values().next().value;
		if (!firstEntry) {
			this.hide();
			return;
		}
		const created = this.ensureElement();
		if (!this.pillEl) {
			return;
		}
		if (this.hideTimer !== null) {
			window.clearTimeout(this.hideTimer);
			this.hideTimer = null;
		}
		const parts = formatLargeTransferParts({
			direction: firstEntry.direction,
			path: firstEntry.path,
			sizeBytes: firstEntry.sizeBytes,
			chunkCurrent: firstEntry.chunkCurrent,
			chunkTotal: firstEntry.chunkTotal,
			extraCount: Math.max(0, this.activeTransfers.size - 1),
		});
		this.dirEl?.setText(parts.arrow);
		this.nameEl?.setText(parts.name);
		this.metaEl?.setText(parts.meta);
		if (this.btnEl) {
			this.btnEl.disabled = false;
			this.btnEl.setAttribute(
				"aria-label",
				tr(
					`大文件传输中：${parts.name} ${parts.meta}，点击查看同步详情`,
					`Transferring ${parts.name} ${parts.meta}, click to view sync status`,
				),
			);
		}
		const announceKey = `${firstEntry.direction}:${firstEntry.path}`;
		if (this.liveRegionEl && this.lastAnnouncedKey !== announceKey) {
			this.lastAnnouncedKey = announceKey;
			const actionText =
				firstEntry.direction === "upload"
					? tr("正在上传", "Uploading")
					: tr("正在下载", "Downloading");
			this.liveRegionEl.setText(
				tr(`${actionText}大文件：${parts.name}`, `${actionText} large file: ${parts.name}`),
			);
		}
		if (created && this.pillEl) {
			// Force layout reflow so the initial opacity/transform fade-in transition plays smoothly
			void this.pillEl.offsetWidth;
		}
		this.pillEl?.toggleClass("is-visible", true);
		this.visible = true;
	}
}
