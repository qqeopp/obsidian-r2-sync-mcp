import { describe, expect, it } from "vitest";
import { sha256Hex } from "../src/crypto";
import {
	basenameOf,
	evaluateSyncTokenStrength,
	formatBytes,
	formatDurationMs,
	formatLargeTransferLabel,
	formatLargeTransferParts,
	formatLogTimestamp,
	formatQuotaBytes,
	formatSyncSummaryParts,
	normalizeServerUrl,
	parseBoundedInt,
	parseBoundedNumber,
	sanitizeDeviceId,
	toWebSocketBaseUrl,
	truncateLabel,
	validateServerUrl,
} from "../src/format";
import { setLocale } from "../src/i18n";
import { sanitizeLoadedSettings } from "../src/settings";
import {
	createObsidianVaultIO,
	InternalWriteTracker,
	type VaultAdapterLike,
} from "../src/vault-io";

function createInMemoryAdapter(initialFiles?: Record<string, ArrayBuffer>) {
	const dirs = new Set<string>();
	const files = new Map<string, ArrayBuffer>(Object.entries(initialFiles ?? {}));
	let mkdirCalls = 0;

	const adapter: VaultAdapterLike = {
		exists: async (p) => dirs.has(p) || files.has(p),
		mkdir: async (p) => {
			mkdirCalls++;
			await new Promise((r) => setTimeout(r, 15));
			if (dirs.has(p)) {
				throw new Error(`Folder already exists: ${p}`);
			}
			dirs.add(p);
		},
		list: async () => ({ files: [], folders: [] }),
		stat: async (p) => {
			const buf = files.get(p);
			return buf ? { type: "file", size: buf.byteLength, mtime: 1234 } : null;
		},
		readBinary: async (p) => {
			const buf = files.get(p);
			if (!buf) throw new Error(`Missing: ${p}`);
			return buf;
		},
		writeBinary: async (p, data) => {
			files.set(p, data);
		},
		remove: async (p) => {
			files.delete(p);
		},
		rmdir: async (p) => {
			dirs.delete(p);
		},
	};

	return { adapter, files, getMkdirCalls: () => mkdirCalls };
}

describe("plugin utilities, security validators, and VaultIO", () => {
	it("parseBoundedInt keeps blank input null while enforcing explicit bounds and 0", () => {
		expect(parseBoundedInt("", 4, 0, 60)).toBeNull();
		expect(parseBoundedInt("   ", 4, 0, 60)).toBeNull();
		expect(parseBoundedInt("0", 4, 0, 60)).toBe(0);
		expect(parseBoundedInt("6", 4, 0, 60)).toBe(6);
		expect(parseBoundedInt("999", 4, 0, 60)).toBe(60);
		expect(parseBoundedInt("-10", 4, 0, 60)).toBe(0);
		expect(parseBoundedInt("not-a-number", 4, 0, 60)).toBe(4);
	});

	it("parseBoundedNumber parses bounded decimals while keeping blank input null", () => {
		expect(parseBoundedNumber("", 10, 0, 10000, 2)).toBeNull();
		expect(parseBoundedNumber("10", 10, 0, 10000, 2)).toBe(10);
		expect(parseBoundedNumber("5.5", 10, 0, 10000, 2)).toBe(5.5);
		expect(parseBoundedNumber("0", 10, 0, 10000, 2)).toBe(0);
		expect(parseBoundedNumber("99999", 10, 0, 10000, 2)).toBe(10000);
		expect(parseBoundedNumber("bad", 10, 0, 10000, 2)).toBe(10);
	});

	it("formats file and R2 quota sizes consistently", () => {
		expect(formatBytes(512)).toBe("512 B");
		expect(formatBytes(2048)).toBe("2.0 KB");
		expect(formatBytes(1024 * 1024 * 2)).toBe("2.00 MB");
		expect(formatQuotaBytes(10 * 1000 * 1000 * 1000)).toBe("10.00 GB");
	});

	it("formats log timestamps, durations, and concise sync summaries", () => {
		const ref = new Date(2026, 4, 15, 18, 30, 0).getTime();
		const sameDay = new Date(2026, 4, 15, 9, 5, 4).getTime();
		const prevDay = new Date(2026, 4, 14, 23, 8, 9).getTime();
		expect(formatLogTimestamp(sameDay, ref)).toBe("09:05:04");
		expect(formatLogTimestamp(prevDay, ref)).toBe("05-14 23:08:09");

		expect(formatDurationMs(340)).toBe("340ms");
		expect(formatDurationMs(1480)).toBe("1.5s");
		const emptyStats = {
			pulled: 0,
			pushed: 0,
			moved: 0,
			merged: 0,
			deletedLocal: 0,
			deletedRemote: 0,
			conflicts: 0,
			skippedTooLarge: 0,
			errors: [],
			latestSeq: 5,
		};
		const sampleStats = {
			pulled: 2,
			pushed: 0,
			moved: 1,
			merged: 0,
			deletedLocal: 1,
			deletedRemote: 0,
			conflicts: 0,
			skippedTooLarge: 0,
			errors: [],
			latestSeq: 9,
		};
		setLocale("zh");
		expect(formatSyncSummaryParts(emptyStats)).toBe("无文件变动");
		expect(formatSyncSummaryParts(sampleStats)).toBe("拉取 2 · 移动 1 · 删除 1");

		setLocale("en");
		expect(formatSyncSummaryParts(emptyStats)).toBe("No changes");
		expect(formatSyncSummaryParts(sampleStats)).toBe("Pulled 2 · Moved 1 · Deleted 1");
		setLocale("auto");
	});

	it("enforces HTTPS/WSS for remote URLs while preserving loopback HTTP/WS", () => {
		expect(normalizeServerUrl("https://sync.example.com/")).toBe("https://sync.example.com");
		expect(toWebSocketBaseUrl("https://sync.example.com/")).toBe("wss://sync.example.com");

		expect(normalizeServerUrl("http://localhost:8787/")).toBe("http://localhost:8787");
		expect(toWebSocketBaseUrl("http://localhost:8787/")).toBe("ws://localhost:8787");
		expect(normalizeServerUrl("http://127.0.0.1:8787")).toBe("http://127.0.0.1:8787");
		expect(toWebSocketBaseUrl("http://127.0.0.1:8787")).toBe("ws://127.0.0.1:8787");
		expect(normalizeServerUrl("http://[::1]:8787/")).toBe("http://[::1]:8787");
		expect(toWebSocketBaseUrl("http://[::1]:8787/")).toBe("ws://[::1]:8787");

		const remoteHttp = validateServerUrl("http://sync.example.com");
		expect(remoteHttp.ok).toBe(false);
		if (!remoteHttp.ok) expect(remoteHttp.error).toMatch(/HTTPS/i);

		const spoofLocalhost = validateServerUrl("http://localhost.evil.com");
		expect(spoofLocalhost.ok).toBe(false);

		const remoteWs = validateServerUrl("ws://sync.example.com");
		expect(remoteWs.ok).toBe(false);
		if (!remoteWs.ok) expect(remoteWs.error).toMatch(/HTTPS/i);

		expect(() => normalizeServerUrl("http://vault.example.com")).toThrow(/HTTPS/i);
		expect(() => toWebSocketBaseUrl("http://vault.example.com")).toThrow(/HTTPS/i);
	});

	it("sanitizes device IDs and evaluates sync token strength", () => {
		expect(sanitizeDeviceId("mac\r\nX-Evil: 1\x7f\u0085")).toBe("macX-Evil: 1");
		expect(sanitizeDeviceId("\r\n\t", "fallback")).toBe("fallback");

		expect(evaluateSyncTokenStrength("dev-sync-token-change-me").level).toBe("warn");
		expect(evaluateSyncTokenStrength("short-token").level).toBe("warn");
		expect(evaluateSyncTokenStrength("abcd1234abcd1234abcd123456").level).toBe("medium");
		expect(
			evaluateSyncTokenStrength("K7mN9pQ2rT4vX6zB8cD0fG2hJ4kL6mN8pQ1rS3tV5wX").level,
		).toBe("good");
	});

	it("hashes ArrayBuffer, full Uint8Array, and Uint8Array subviews accurately", async () => {
		const expectedAbc = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
		const full = new TextEncoder().encode("abc");
		expect(await sha256Hex(full)).toBe(expectedAbc);
		expect(await sha256Hex(full.buffer)).toBe(expectedAbc);

		const backing = new Uint8Array([0xff, 0x61, 0x62, 0x63, 0xfe]);
		const subview = backing.subarray(1, 4);
		expect(await sha256Hex(subview)).toBe(expectedAbc);
	});

	it("deduplicates concurrent mkdir calls when writing multiple files into a new nested folder", async () => {
		const { adapter, files, getMkdirCalls } = createInMemoryAdapter();
		const tracker = new InternalWriteTracker();
		const vaultIO = createObsidianVaultIO(
			{
				adapter,
				configDir: ".obsidian",
				getFiles: () =>
					[...files.entries()].map(([path, buf]) => ({
						path,
						stat: { size: buf.byteLength, mtime: 1234 },
					})),
			},
			tracker,
		);

		const sample = new Uint8Array([1, 2, 3]).buffer;
		await Promise.all([
			vaultIO.writeBinary("Shared/Sub/a.md", sample),
			vaultIO.writeBinary("Shared/Sub/b.md", sample),
			vaultIO.writeBinary("Shared/Sub/c.md", sample),
			vaultIO.writeBinary("Shared/Sub/d.md", sample),
		]);

		// Only one mkdir per directory segment despite 4 concurrent writers
		expect(getMkdirCalls()).toBe(2);
		expect(files.size).toBe(4);
		expect(tracker.isInternalPath("Shared/Sub/a.md")).toBe(true);
		const listed = await vaultIO.listEntries!();
		expect(listed).toHaveLength(4);
	});

	it("hard-blocks reads/writes/deletes inside configDir/plugins and data.json even if ignore settings are empty", async () => {
		const sample = new Uint8Array([1, 2, 3]).buffer;
		const { adapter, files } = createInMemoryAdapter({
			".obsidian-custom/plugins/cloudflare-r2-sync/data.json": sample,
			".obsidian-custom/plugins/evil/main.js": sample,
			".obsidian-custom/workspace.json": sample,
			".obsidian-custom/data.json": sample,
			".obsidian-custom/appearance.json": sample,
			"Notes/normal.md": sample,
		});

		const tracker = new InternalWriteTracker();
		const vaultIO = createObsidianVaultIO(
			{
				adapter,
				configDir: ".obsidian-custom",
				getFiles: () => [
					{ path: "Notes/normal.md", stat: { size: sample.byteLength, mtime: 1234 } },
					{
						path: ".obsidian-custom/plugins/evil/main.js",
						stat: { size: sample.byteLength, mtime: 1234 },
					},
				],
			},
			tracker,
		);

		const blockedPaths = [
			".obsidian/plugins/cloudflare-r2-sync/data.json",
			".obsidian/plugins/evil/main.js",
			".obsidian-custom/plugins/cloudflare-r2-sync/data.json",
			".obsidian-custom/plugins/evil/main.js",
			".obsidian-custom/workspace.json",
			".obsidian/workspace.json",
			".obsidian-custom/data.json",
			".obsidian/data.json",
			".obsidian/snippets/data.json",
			".obsidian/appearance.json",
			".obsidian-custom/appearance.json",
			".obsidian/themes/Minimal/theme.css",
			".obsidian./plugins/evil/main.js",
			"OBSIDI~1/data.json",
		];

		for (const p of blockedPaths) {
			await expect(vaultIO.readBinary(p)).rejects.toThrow(/Blocked unsafe vault/);
			await expect(vaultIO.writeBinary(p, sample)).rejects.toThrow(/Blocked unsafe vault/);
			await expect(vaultIO.remove(p)).rejects.toThrow(/Blocked unsafe vault/);
			expect(await vaultIO.exists(p)).toBe(false);
			expect(await vaultIO.stat!(p)).toBeNull();
		}

		// Normal vault files remain accessible while all configDir files are excluded
		await vaultIO.writeBinary("Notes/extra.md", sample);
		expect(files.has("Notes/extra.md")).toBe(true);
		const listedPaths = await vaultIO.listFiles();
		expect(listedPaths).toContain("Notes/normal.md");
		expect(listedPaths).not.toContain(".obsidian/appearance.json");
		expect(listedPaths).not.toContain(".obsidian-custom/plugins/evil/main.js");
	});

	it("sanitizeLoadedSettings drops obsolete keys like syncCoreConfig and strictly validates booleans and numbers", () => {
		const sanitized = sanitizeLoadedSettings(
			{
				language: "zh",
				serverUrl: "  https://sync.example.com  ",
				syncToken: "  secret-token  ",
				deviceId: "",
				syncOnStartup: "false",
				autoSyncPaused: null,
				realtimeSyncEnabled: 1,
				syncOnEditDebounceSeconds: "8",
				autoSyncIntervalMinutes: 999,
				maxFileSizeMB: 150,
				quotaGb: 0.01,
				quotaStopPercent: 90,
				ignoredPathsText: ".obsidian/\nPrivate/",
				syncCoreConfig: true,
				legacyExtraKey: { nested: true },
			},
			() => "device-fallback",
		);

		expect("syncCoreConfig" in sanitized).toBe(false);
		expect("legacyExtraKey" in sanitized).toBe(false);
		expect(sanitized).toEqual({
			language: "zh",
			serverUrl: "https://sync.example.com",
			syncToken: "secret-token",
			deviceId: "device-fallback",
			syncOnStartup: true,
			autoSyncPaused: false,
			realtimeSyncEnabled: true,
			syncOnEditDebounceSeconds: 8,
			autoSyncIntervalMinutes: 120,
			largeTransferNoticeMB: 2,
			maxFileSizeMB: 150,
			quotaGb: 0.1,
			quotaStopPercent: 90,
			ignoredPathsText: ".obsidian/\nPrivate/",
		});
	});

	it("normalizes NFD vault paths to NFC in buildAllEntries and InternalWriteTracker", async () => {
		const nfdPath = "Notes/cafe\u0301.md";
		const nfcPath = "Notes/caf\u00e9.md";
		const sample = new Uint8Array([1, 2, 3]).buffer;
		const { adapter } = createInMemoryAdapter({ [nfcPath]: sample });
		const tracker = new InternalWriteTracker();
		const vaultIO = createObsidianVaultIO(
			{
				adapter,
				configDir: ".obsidian",
				getFiles: () => [{ path: nfdPath, stat: { size: sample.byteLength, mtime: 1234 } }],
			},
			tracker,
		);

		expect(await vaultIO.listFiles()).toEqual([nfcPath]);
		expect(await vaultIO.listEntries!()).toEqual([{ path: nfcPath, size: 3, mtime: 1234 }]);

		tracker.mark(nfcPath, { size: 3, mtime: 1234 });
		expect(tracker.isInternalPath(nfdPath)).toBe(true);
		expect(tracker.isInternalFile({ path: nfdPath, stat: { size: 3, mtime: 1234 } }, "write")).toBe(
			true,
		);
	});

	it("sanitizes largeTransferNoticeMB bounds and formats compact large-transfer pill labels", () => {
		expect(sanitizeLoadedSettings({ largeTransferNoticeMB: 0 }).largeTransferNoticeMB).toBe(0);
		expect(sanitizeLoadedSettings({ largeTransferNoticeMB: 1.56 }).largeTransferNoticeMB).toBe(1.6);
		expect(sanitizeLoadedSettings({ largeTransferNoticeMB: 999 }).largeTransferNoticeMB).toBe(500);
		expect(sanitizeLoadedSettings({ largeTransferNoticeMB: -4 }).largeTransferNoticeMB).toBe(0);
		expect(sanitizeLoadedSettings({ largeTransferNoticeMB: "bad" }).largeTransferNoticeMB).toBe(2);

		expect(
			formatLargeTransferLabel({
				direction: "upload",
				path: "Slides/Lecture13.pdf",
				sizeBytes: 3 * 1024 * 1024,
				extraCount: 0,
			}),
		).toBe("↑ Lecture13.pdf · 3.00 MB");
		expect(
			formatLargeTransferParts({
				direction: "download",
				path: "文档/超长中文附件名称截断显示测试.pdf",
				sizeBytes: Math.round(43.04 * 1024 * 1024),
				chunkCurrent: 2,
				chunkTotal: 5,
				extraCount: 1,
			}),
		).toEqual({
			arrow: "↓",
			name: "超长中文附件名称截断显示测试.pdf",
			meta: "· 43.04 MB (2/5) +1",
		});
		expect(
			formatLargeTransferLabel({
				direction: "download",
				path: "Books/VeryLongTextbookFileNameForTestingTruncation.pdf",
				sizeBytes: Math.round(20.33 * 1024 * 1024),
				chunkCurrent: 2,
				chunkTotal: 3,
				extraCount: 1,
			}),
		).toBe("↓ VeryLongTextbookFileN… · 20.33 MB (2/3) +1");
	});

	it("handles format edge cases: surrogate-safe truncateLabel, GB formatBytes, decimal formatQuotaBytes, basenameOf, and query/hash URL rejection", () => {
		expect(truncateLabel("🚀🔥✨🎉", 3)).toBe("🚀🔥…");
		expect(truncateLabel("hello", 0)).toBe("");
		expect(truncateLabel("hello", 1)).toBe("…");
		expect(basenameOf("a\\b\\c.md")).toBe("c.md");
		expect(basenameOf("folder/sub/")).toBe("sub");

		expect(formatBytes(-5)).toBe("0 B");
		expect(formatBytes(2 * 1024 * 1024 * 1024)).toBe("2.00 GB");
		expect(formatQuotaBytes(1500)).toBe("1.5 KB");
		expect(formatQuotaBytes(-1)).toBe("0 B");

		expect(validateServerUrl("https://sync.example.com/?token=1").ok).toBe(false);
		expect(validateServerUrl("https://sync.example.com/#section").ok).toBe(false);
	});

	it("tracks in-flight writes without TTL expiry, clears marks on error, returns post-write stat, and avoids concurrent rmdir races", async () => {
		const { adapter, files } = createInMemoryAdapter();
		const tracker = new InternalWriteTracker();
		const sample = new Uint8Array([1, 2, 3, 4]).buffer;

		// Failed remove must NOT leave a deleted suppression mark behind
		const failingAdapter: VaultAdapterLike = {
			...adapter,
			exists: async (p) => p === "Notes/locked.md" || adapter.exists(p),
			remove: async () => {
				throw new Error("EBUSY");
			},
		};
		const failingVaultIO = createObsidianVaultIO(
			{ adapter: failingAdapter, configDir: ".obsidian", getFiles: () => [] },
			tracker,
		);
		await expect(failingVaultIO.remove("Notes/locked.md")).rejects.toThrow("EBUSY");
		expect(tracker.isInternalFile({ path: "Notes/locked.md" }, "delete")).toBe(false);

		// In-flight write remains suppressed indefinitely until finish(true)
		tracker.begin("Notes/slow.md", { size: 4 });
		expect(tracker.isInternalFile({ path: "Notes/slow.md", stat: { size: 4, mtime: 100 } }, "write")).toBe(true);
		// Case-variant lookup requires matching stat
		expect(tracker.isInternalFile({ path: "Notes/SLOW.md", stat: { size: 4, mtime: 100 } }, "write")).toBe(true);
		expect(tracker.isInternalFile({ path: "Notes/SLOW.md", stat: { size: 99, mtime: 100 } }, "write")).toBe(false);
		tracker.finish("Notes/slow.md", false);
		expect(tracker.isInternalPath("Notes/slow.md")).toBe(false);

		// writeBinary returns post-write stat directly
		const vaultIO = createObsidianVaultIO(
			{ adapter, configDir: ".obsidian", getFiles: () => [] },
			tracker,
		);
		const writtenStat = await vaultIO.writeBinary("Notes/fast.md", sample);
		expect(writtenStat).toEqual({ size: 4, mtime: 1234 });
		expect(files.has("Notes/fast.md")).toBe(true);

		// Case-insensitivity probe detects case-insensitive adapter via .obsidian/.OBSIDIAN
		const ciAdapter: VaultAdapterLike = {
			...adapter,
			exists: async (p) => p.toLowerCase() === ".obsidian",
			list: async () => ({ files: [], folders: [".obsidian"] }),
		};
		const ciVaultIO = createObsidianVaultIO(
			{ adapter: ciAdapter, configDir: ".obsidian", getFiles: () => [] },
			new InternalWriteTracker(),
		);
		expect(await ciVaultIO.isCaseInsensitive!()).toBe(true);
	});
});
