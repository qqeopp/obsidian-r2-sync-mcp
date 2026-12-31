import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("obsidian", () => ({
	apiVersion: "1.7.2",
	Platform: { isMobile: false },
	setIcon: (el: { setAttribute?: (k: string, v: string) => void }, name: string) => {
		el.setAttribute?.("data-icon", name);
	},
	requestUrl: () => {
		throw new Error("Unexpected requestUrl");
	},
	Plugin: class Plugin {},
	PluginSettingTab: class PluginSettingTab {},
	Modal: class Modal {},
	Notice: class Notice {
		constructor(public message: string, public timeout?: number) {}
		hide(): void {}
		setMessage(message: string): void {
			this.message = message;
		}
	},
	Setting: class Setting {},
	TAbstractFile: class TAbstractFile {},
	TFile: class TFile {},
}));

import { formatLocaleDateTime, setLocale } from "../src/i18n";
import {
	CoalescingSaver,
	hydratePersistedData,
	reconcilePendingRenames,
	type SyncRunSnapshot,
} from "../src/main";
import { computeLineDiff } from "../src/revisions-modal";
import { sanitizeLoadedSettings } from "../src/settings";
import { StatusBarController, type StatusBarViewState } from "../src/status-bar";
import {
	LARGE_TRANSFER_HIDE_CLEANUP_MS,
	LARGE_TRANSFER_SHOW_DELAY_MS,
	LargeTransferPillController,
} from "../src/transfer-pill";

interface FakeEl {
	tag: string;
	classes: Set<string>;
	attrs: Map<string, string>;
	children: FakeEl[];
	parent: FakeEl | null;
	textContent: string;
	disabled: boolean;
	tabIndex: number;
	offsetWidth: number;
	isConnected: boolean;
	ownerDocument: FakeDoc;
	listeners: Map<string, Array<(evt?: unknown) => void>>;
	addClass(cls: string): void;
	removeClass(cls: string): void;
	toggleClass(cls: string, force: boolean): void;
	setAttribute(k: string, v: string): void;
	getAttribute(k: string): string | null;
	setText(text: string): void;
	empty(): void;
	remove(): void;
	onClickEvent(cb: () => void): void;
	addEventListener(type: string, cb: (evt?: unknown) => void): void;
	dispatch(type: string, evt?: unknown): void;
	createDiv(opts?: { cls?: string; attr?: Record<string, string>; text?: string }): FakeEl;
	createSpan(opts?: { cls?: string; attr?: Record<string, string>; text?: string }): FakeEl;
	createEl(
		tag: string,
		opts?: { cls?: string; attr?: Record<string, string>; text?: string },
	): FakeEl;
}

interface FakeDoc {
	body: FakeEl;
}

function createFakeElement(tag: string, doc: FakeDoc): FakeEl {
	const el: FakeEl = {
		tag,
		classes: new Set<string>(),
		attrs: new Map<string, string>(),
		children: [],
		parent: null,
		textContent: "",
		disabled: false,
		tabIndex: -1,
		offsetWidth: 100,
		isConnected: true,
		ownerDocument: doc,
		listeners: new Map(),
		addClass(cls: string) {
			for (const token of cls.split(/\s+/).filter(Boolean)) {
				el.classes.add(token);
			}
		},
		removeClass(cls: string) {
			for (const token of cls.split(/\s+/).filter(Boolean)) {
				el.classes.delete(token);
			}
		},
		toggleClass(cls: string, force: boolean) {
			if (force) el.addClass(cls);
			else el.removeClass(cls);
		},
		setAttribute(k: string, v: string) {
			el.attrs.set(k, v);
		},
		getAttribute(k: string) {
			return el.attrs.get(k) ?? null;
		},
		setText(text: string) {
			el.textContent = text;
		},
		empty() {
			for (const c of el.children) {
				c.parent = null;
				c.isConnected = false;
			}
			el.children = [];
			el.textContent = "";
		},
		remove() {
			if (el.parent) {
				el.parent.children = el.parent.children.filter((c) => c !== el);
				el.parent = null;
			}
			el.isConnected = false;
		},
		onClickEvent(cb: () => void) {
			el.addEventListener("click", cb);
		},
		addEventListener(type: string, cb: (evt?: unknown) => void) {
			const list = el.listeners.get(type) ?? [];
			list.push(cb);
			el.listeners.set(type, list);
		},
		dispatch(type: string, evt?: unknown) {
			for (const cb of el.listeners.get(type) ?? []) {
				cb(evt);
			}
		},
		createDiv(opts) {
			return el.createEl("div", opts);
		},
		createSpan(opts) {
			return el.createEl("span", opts);
		},
		createEl(childTag, opts) {
			const child = createFakeElement(childTag, doc);
			child.parent = el;
			child.isConnected = el.isConnected;
			if (opts?.cls) child.addClass(opts.cls);
			if (opts?.attr) {
				for (const [k, v] of Object.entries(opts.attr)) {
					child.setAttribute(k, v);
				}
			}
			if (opts?.text !== undefined) child.setText(opts.text);
			el.children.push(child);
			return child;
		},
	};
	return el;
}

function createFakeDoc(): FakeDoc {
	const doc = {} as FakeDoc;
	doc.body = createFakeElement("body", doc);
	return doc;
}

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	setLocale("auto");
});

describe("CoalescingSaver", () => {
	it("coalesces bursts of concurrent saves into a single follow-up write capturing latest state", async () => {
		let state = 0;
		const persistedValues: number[] = [];
		let releaseFirst!: () => void;
		let callCount = 0;

		const saver = new CoalescingSaver(async () => {
			callCount++;
			const snapshot = state;
			if (callCount === 1) {
				await new Promise<void>((resolve) => {
					releaseFirst = resolve;
				});
			}
			persistedValues.push(snapshot);
		});

		state = 1;
		const p1 = saver.save();
		expect(saver.isRunning()).toBe(true);

		// Burst of 4 concurrent writes while write #1 is still in flight
		state = 2;
		const p2 = saver.save();
		state = 3;
		const p3 = saver.save();
		state = 4;
		const p4 = saver.save();
		state = 5;
		const p5 = saver.save();

		expect(p2).toBe(p3);
		expect(p3).toBe(p4);
		expect(p4).toBe(p5);

		releaseFirst();
		await Promise.all([p1, p2, p3, p4, p5]);

		expect(callCount).toBe(2);
		expect(persistedValues).toEqual([1, 5]);
		expect(saver.hasPending()).toBe(false);
	});

	it("still runs the queued follow-up save if the first write throws", async () => {
		let attempt = 0;
		let releaseFirst!: () => void;
		const saver = new CoalescingSaver(async () => {
			attempt++;
			if (attempt === 1) {
				await new Promise<void>((resolve) => {
					releaseFirst = resolve;
				});
				throw new Error("transient write failure");
			}
		});

		const p1 = saver.save();
		const p2 = saver.save();
		releaseFirst();

		await expect(p1).rejects.toThrow("transient write failure");
		await expect(p2).resolves.toBeUndefined();
		expect(attempt).toBe(2);
	});
});

describe("reconcilePendingRenames", () => {
	it("preserves chained B->C renames when A->B completes while B->C occurred mid-sync", () => {
		const live = new Map<string, string>([
			["A.md", "C.md"], // user chained B.md -> C.md while A.md -> B.md was syncing
			["X.md", "Y.md"], // completed cleanly
			["Keep.md", "StillPending.md"], // not yet synced
		]);
		const used = new Map<string, string>([
			["A.md", "B.md"],
			["X.md", "Y.md"],
			["Keep.md", "StillPending.md"],
		]);
		const nextSyncedFiles = {
			"B.md": { version: 2 },
			"Y.md": { version: 1 },
			"Keep.md": { version: 1 },
		};

		reconcilePendingRenames(live, used, nextSyncedFiles);

		expect(live.has("A.md")).toBe(false);
		expect(live.get("B.md")).toBe("C.md");
		expect(live.has("X.md")).toBe(false);
		expect(live.get("Keep.md")).toBe("StillPending.md");
	});

	it("normalizes NFD paths to NFC when reconciling pending renames", () => {
		const nfdOld = "Notes/cafe\u0301.md";
		const nfcOld = "Notes/caf\u00e9.md";
		const nfdMid = "Notes/resume\u0301.md";
		const nfcMid = "Notes/resum\u00e9.md";
		const nfcFinal = "Notes/final.md";

		const live = new Map<string, string>([[nfdOld, nfcFinal]]);
		const used = new Map<string, string>([[nfdOld, nfdMid]]);
		const nextSyncedFiles = {
			[nfcMid]: { version: 2 },
		};

		reconcilePendingRenames(live, used, nextSyncedFiles);

		expect(live.has(nfdOld)).toBe(false);
		expect(live.has(nfcOld)).toBe(false);
		expect(live.get(nfcMid)).toBe(nfcFinal);
	});
});

describe("hydratePersistedData & settings sanitization", () => {
	it("defensively hydrates corrupted data.json without crashing", () => {
		const hydrated = hydratePersistedData(
			{
				settings: { largeTransferNoticeMB: 0.04, quotaGb: "bad" },
				syncState: {
					lastSeq: -5,
					syncedFiles: ["corrupt-array"],
				},
				lastSyncAt: Number.NaN,
				lastStats: { pulled: 3 }, // missing errors array
				lastQuota: { usedPercent: "95" }, // invalid non-number
				logs: [
					null,
					{ time: Number.NaN, message: "bad" },
					{ time: 1700000000000, level: "warn", message: "  hello world  " },
					{ time: 1700000001000, level: "bogus", message: "fallback info" },
				],
			},
			() => "device-clean",
		);

		expect(hydrated.settings.deviceId).toBe("device-clean");
		expect(hydrated.settings.largeTransferNoticeMB).toBe(0.1);
		expect(hydrated.settings.quotaGb).toBe(10);
		expect(hydrated.syncState).toEqual({ lastSeq: 0, syncedFiles: {} });
		expect(hydrated.lastSyncAt).toBeNull();
		expect(hydrated.lastStats).toBeNull();
		expect(hydrated.lastQuota).toBeNull();
		expect(hydrated.status).toBe("idle");
		expect(hydrated.logs).toEqual([
			{ time: 1700000000000, level: "warn", message: "hello world" },
			{ time: 1700000001000, level: "info", message: "fallback info" },
		]);
	});

	it("restores error, partial_error, and success statuses accurately", () => {
		const errState = hydratePersistedData({ lastError: "HTTP 500" }, () => "d1");
		expect(errState.status).toBe("error");

		const partialState = hydratePersistedData(
			{
				lastSyncAt: 1700000000000,
				lastStats: {
					pulled: 1,
					pushed: 0,
					moved: 0,
					merged: 0,
					deletedLocal: 0,
					deletedRemote: 0,
					conflicts: 0,
					skippedTooLarge: 0,
					errors: [{ path: "a.md", message: "disk full" }],
					latestSeq: 2,
				},
			},
			() => "d2",
		);
		expect(partialState.status).toBe("partial_error");

		const okState = hydratePersistedData({ lastSyncAt: 1700000000000 }, () => "d3");
		expect(okState.status).toBe("success");
	});

	it("clamps sub-0.1 positive largeTransferNoticeMB and respects explicit locale formatting", () => {
		expect(sanitizeLoadedSettings({ largeTransferNoticeMB: 0.02 }).largeTransferNoticeMB).toBe(0.1);
		expect(sanitizeLoadedSettings({ largeTransferNoticeMB: 0 }).largeTransferNoticeMB).toBe(0);
		expect(sanitizeLoadedSettings({ largeTransferNoticeMB: 1.56 }).largeTransferNoticeMB).toBe(1.6);

		const ts = Date.UTC(2026, 4, 15, 12, 30, 0);
		expect(formatLocaleDateTime(ts, "en")).toMatch(/2026/);
		expect(formatLocaleDateTime(ts, "zh")).toMatch(/2026/);
	});
});

describe("computeLineDiff", () => {
	it("returns empty diff for identical texts (including CRLF vs LF)", () => {
		expect(computeLineDiff("a\r\nb\r\nc", "a\nb\nc")).toEqual([]);
	});

	it("emits add/remove lines with context and collapses long unchanged stretches", () => {
		setLocale("en");
		const oldLines = Array.from({ length: 20 }, (_, i) => `line-${i + 1}`);
		const newLines = [...oldLines];
		newLines[10] = "line-11-restored";
		const diff = computeLineDiff(oldLines.join("\n"), newLines.join("\n"), { contextLines: 2 });

		expect(diff.some((d) => d.type === "remove" && d.text === "line-11")).toBe(true);
		expect(diff.some((d) => d.type === "add" && d.text === "line-11-restored")).toBe(true);
		expect(diff.filter((d) => d.type === "info").length).toBe(2);
	});

	it("falls back to an info message when divergent middle region exceeds maxCells", () => {
		setLocale("en");
		const a = Array.from({ length: 40 }, (_, i) => `old-${i}`).join("\n");
		const b = Array.from({ length: 40 }, (_, i) => `new-${i}`).join("\n");
		const diff = computeLineDiff(a, b, { maxCells: 50 });
		expect(diff).toHaveLength(1);
		expect(diff[0]?.type).toBe("info");
		expect(diff[0]?.text).toMatch(/line diff omitted/i);
	});
});

describe("LargeTransferPillController", () => {
	it("delays visibility, announces per-file only once across chunks, and cleans up DOM", () => {
		vi.useFakeTimers();
		setLocale("en");
		const fakeDoc = createFakeDoc();
		vi.stubGlobal("activeDocument", fakeDoc);
		vi.stubGlobal("window", {
			setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms) as unknown as number,
			clearTimeout: (id: number) => clearTimeout(id as unknown as ReturnType<typeof setTimeout>),
		});

		let thresholdMB = 2;
		let opened = 0;
		const ctrl = new LargeTransferPillController({
			getThresholdMB: () => thresholdMB,
			isUnloaded: () => false,
			onOpenStatus: () => {
				opened++;
			},
		});

		// Manual sync events and sub-threshold files are ignored
		ctrl.handleEvent(
			{ state: "start", direction: "upload", path: "big.pdf", sizeBytes: 5 * 1024 * 1024 },
			true,
		);
		ctrl.handleEvent(
			{ state: "start", direction: "upload", path: "small.md", sizeBytes: 1024 },
			false,
		);
		expect(ctrl.getActiveCount()).toBe(0);

		// Background large upload starts -> hidden until 400ms delay elapses
		ctrl.handleEvent(
			{
				state: "start",
				direction: "upload",
				path: "Assets/slides.pdf",
				sizeBytes: 10 * 1024 * 1024,
				chunkCurrent: 1,
				chunkTotal: 3,
			},
			false,
		);
		expect(ctrl.isVisible()).toBe(false);

		vi.advanceTimersByTime(LARGE_TRANSFER_SHOW_DELAY_MS);
		expect(ctrl.isVisible()).toBe(true);
		expect(fakeDoc.body.children).toHaveLength(1);

		const pill = fakeDoc.body.children[0]!;
		const liveRegion = pill.children[0]!;
		const btn = pill.children[1]!;
		expect(liveRegion.getAttribute("role")).toBe("status");
		expect(liveRegion.getAttribute("aria-live")).toBe("polite");
		const initialAnnouncement = liveRegion.textContent;
		expect(initialAnnouncement).toContain("slides.pdf");

		// Spy on liveRegion.setText to verify chunk progress updates do NOT spam aria-live
		const liveSpy = vi.spyOn(liveRegion, "setText");
		ctrl.handleEvent(
			{
				state: "progress",
				direction: "upload",
				path: "Assets/slides.pdf",
				sizeBytes: 10 * 1024 * 1024,
				chunkCurrent: 2,
				chunkTotal: 3,
			},
			false,
		);
		expect(liveSpy).not.toHaveBeenCalled();

		// Clicking pill opens status modal
		btn.dispatch("click");
		expect(opened).toBe(1);

		// Raising threshold above 10 MB hides pill and removes DOM after fade-out
		thresholdMB = 20;
		ctrl.refreshThreshold();
		expect(ctrl.isVisible()).toBe(false);
		expect(btn.disabled).toBe(true);
		vi.advanceTimersByTime(LARGE_TRANSFER_HIDE_CLEANUP_MS);
		expect(fakeDoc.body.children).toHaveLength(0);
	});

	it("mounts into getTargetDocument instead of activeDocument when provided (mobile main view vs drawer)", () => {
		vi.useFakeTimers();
		setLocale("en");
		const drawerDoc = createFakeDoc();
		const mainDoc = createFakeDoc();
		vi.stubGlobal("activeDocument", drawerDoc);
		vi.stubGlobal("window", {
			setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms) as unknown as number,
			clearTimeout: (id: number) => clearTimeout(id as unknown as ReturnType<typeof setTimeout>),
		});

		const ctrl = new LargeTransferPillController({
			getThresholdMB: () => 2,
			isUnloaded: () => false,
			getTargetDocument: () => mainDoc as unknown as Document,
			onOpenStatus: () => {},
		});

		ctrl.handleEvent(
			{
				state: "start",
				direction: "download",
				path: "Slides/deck.pdf",
				sizeBytes: 8 * 1024 * 1024,
			},
			false,
		);
		vi.advanceTimersByTime(LARGE_TRANSFER_SHOW_DELAY_MS);
		expect(ctrl.isVisible()).toBe(true);
		expect(mainDoc.body.children).toHaveLength(1);
		expect(drawerDoc.body.children).toHaveLength(0);

		ctrl.destroy();
		expect(mainDoc.body.children).toHaveLength(0);
	});
});

describe("StatusBarController", () => {
	it("supports keyboard activation, accessibility attributes, and state rendering", () => {
		vi.useFakeTimers();
		setLocale("en");
		const fakeDoc = createFakeDoc();
		vi.stubGlobal("window", {
			setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms) as unknown as number,
			clearTimeout: (id: number) => clearTimeout(id as unknown as ReturnType<typeof setTimeout>),
		});

		const el = createFakeElement("div", fakeDoc);
		let activations = 0;
		let reminderExpiries = 0;
		const ctrl = new StatusBarController(
			el as unknown as HTMLElement,
			() => {
				activations++;
			},
			() => {
				reminderExpiries++;
			},
		);

		expect(el.classes.has("cloud-sync-status")).toBe(true);
		expect(el.classes.has("mod-clickable")).toBe(true);
		expect(el.getAttribute("role")).toBe("button");
		expect(el.tabIndex).toBe(0);
		expect(el.children[0]?.getAttribute("aria-hidden")).toBe("true");

		el.dispatch("click");
		let prevented = false;
		el.dispatch("keydown", { key: "Enter", preventDefault: () => (prevented = true) });
		expect(prevented).toBe(true);
		el.dispatch("keydown", { key: " ", preventDefault: () => {} });
		el.dispatch("keydown", { key: "Escape", preventDefault: () => {} });
		expect(activations).toBe(3);

		const baseSnap: SyncRunSnapshot = {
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
		const baseState: StatusBarViewState = {
			snapshot: baseSnap,
			trackedCount: 12,
			autoSyncPaused: false,
			realtimeSyncEnabled: true,
			realtimeState: "connected",
			lastQuota: null,
			quotaStopPercent: 95,
			quotaLimitReached: false,
		};

		ctrl.refresh(baseState);
		expect(el.children[1]?.textContent).toBe("R2 sync");

		ctrl.refresh({
			...baseState,
			snapshot: {
				...baseSnap,
				status: "syncing",
				phase: "pushing",
				current: 2,
				total: 5,
				chunkCurrent: 1,
				chunkTotal: 4,
			},
		});
		expect(el.children[1]?.textContent).toBe("Syncing...");
		expect(el.getAttribute("aria-label")).toContain("chunk 1/4");

		ctrl.flashQuotaReminder(true);
		vi.advanceTimersByTime(8200);
		expect(reminderExpiries).toBe(1);

		ctrl.destroy();
		el.dispatch("click");
		expect(activations).toBe(3);
	});
});
