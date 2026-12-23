import { describe, expect, it } from "vitest";
import { QuotaExceededApiError } from "../src/api-client";
import { sha256Hex } from "../src/crypto";
import { isMergeableTextFile, threeWayMerge } from "../src/merge";
import {
	buildConflictPath,
	type ChunkProgressCallback,
	type DeleteFileResult,
	hasUnsafePathSegment,
	hasWindowsIllegalPathSegment,
	MassDeleteGuardError,
	type MoveFileResult,
	type PutFileResult,
	type RemoteFileChange,
	shouldIgnorePath,
	SyncEngine,
	type SyncLogLevel,
	type SyncProgressEvent,
	type SyncState,
	type SyncTransferEvent,
	type SyncTransport,
	type SyncVaultIO,
} from "../src/sync-engine";

function toBuf(text: string): ArrayBuffer {
	const encoded = new TextEncoder().encode(text);
	const out = new Uint8Array(encoded.byteLength);
	out.set(encoded);
	return out.buffer;
}

function fromBuf(buf: ArrayBuffer): string {
	return new TextDecoder("utf-8", { ignoreBOM: true }).decode(new Uint8Array(buf));
}

class MemoryVaultIO implements SyncVaultIO {
	files = new Map<string, ArrayBuffer>();
	mtimes = new Map<string, number>();
	readBinaryCalls: string[] = [];
	listEntries?: () => Promise<Array<{ path: string; size?: number; mtime?: number }>>;
	isCaseInsensitive?: () => Promise<boolean> | boolean;

	seed(path: string, content: string, mtime = 1000) {
		this.files.set(path, toBuf(content));
		this.mtimes.set(path, mtime);
	}
	readText(path: string): string | undefined {
		const b = this.files.get(path);
		return b ? fromBuf(b) : undefined;
	}
	async listFiles(): Promise<string[]> {
		return [...this.files.keys()];
	}
	async stat(path: string): Promise<{ size: number; mtime: number } | null> {
		const b = this.files.get(path);
		if (!b) return null;
		return { size: b.byteLength, mtime: this.mtimes.get(path) ?? 1000 };
	}
	async exists(path: string): Promise<boolean> {
		return this.files.has(path);
	}
	async readBinary(path: string): Promise<ArrayBuffer> {
		this.readBinaryCalls.push(path);
		const b = this.files.get(path);
		if (!b) throw new Error(`Missing local file: ${path}`);
		return b;
	}
	async writeBinary(path: string, data: ArrayBuffer): Promise<void> {
		this.files.set(path, data);
		this.mtimes.set(path, Date.now());
	}
	async remove(path: string): Promise<void> {
		this.files.delete(path);
		this.mtimes.delete(path);
	}
}

class MemoryServerTransport implements SyncTransport {
	seq = 0;
	records = new Map<string, { meta: RemoteFileChange; data: ArrayBuffer }>();
	revisions = new Map<string, string>();
	putCalls: string[] = [];
	deleteCalls: string[] = [];
	moveCalls: Array<{ fromPath: string; toPath: string }> = [];

	private archiveRecord(rec: { meta: RemoteFileChange; data: ArrayBuffer } | undefined) {
		if (!rec || rec.meta.deleted === 1) return;
		this.revisions.set(`${rec.meta.path}@${rec.meta.version}`, fromBuf(rec.data));
	}

	async applyRemote(path: string, content: string, actor = "mcp:owner"): Promise<RemoteFileChange> {
		const data = toBuf(content);
		const existing = this.records.get(path);
		this.archiveRecord(existing);
		const prev = existing?.meta;
		this.seq++;
		const meta: RemoteFileChange = {
			path,
			sha256: await sha256Hex(data),
			size: data.byteLength,
			content_type: "text/markdown; charset=utf-8",
			version: prev ? prev.version + 1 : 1,
			seq: this.seq,
			deleted: 0,
			updated_at: Date.now(),
			updated_by: actor,
		};
		this.records.set(path, { meta, data });
		return meta;
	}

	deleteRemoteDirectly(path: string) {
		const cur = this.records.get(path);
		if (!cur) return;
		this.archiveRecord(cur);
		this.seq++;
		cur.meta = {
			...cur.meta,
			version: cur.meta.version + 1,
			seq: this.seq,
			deleted: 1,
		};
	}

	async getChanges(sinceSeq: number) {
		const changes = [...this.records.values()]
			.map((r) => r.meta)
			.filter((m) => m.seq > sinceSeq)
			.sort((a, b) => a.seq - b.seq);
		return { latestSeq: this.seq, hasMore: false, changes };
	}

	async downloadFile(
		path: string,
		_options?: { expectedSize?: number; onChunkProgress?: ChunkProgressCallback },
	): Promise<ArrayBuffer> {
		const rec = this.records.get(path);
		if (!rec || rec.meta.deleted === 1) throw new Error(`Remote missing: ${path}`);
		return rec.data;
	}

	async putFile(
		path: string,
		data: ArrayBuffer,
		baseVersion?: number,
		_options?: { sha256?: string; onChunkProgress?: ChunkProgressCallback },
	): Promise<PutFileResult> {
		this.putCalls.push(path);
		const existing = this.records.get(path);
		if (baseVersion === 0 && existing && existing.meta.deleted === 0) {
			return { status: "conflict", current: existing.meta };
		}
		if (
			baseVersion !== undefined &&
			baseVersion > 0 &&
			(!existing || existing.meta.deleted === 1 || existing.meta.version !== baseVersion)
		) {
			return { status: "conflict", current: existing?.meta ?? null };
		}
		const sha256 = await sha256Hex(data);
		if (existing && existing.meta.deleted === 0 && existing.meta.sha256 === sha256) {
			return { status: "ok", file: existing.meta, unchanged: true };
		}
		this.archiveRecord(existing);
		this.seq++;
		const meta: RemoteFileChange = {
			path,
			sha256,
			size: data.byteLength,
			content_type: "text/markdown",
			version: existing ? existing.meta.version + 1 : 1,
			seq: this.seq,
			deleted: 0,
			updated_at: Date.now(),
			updated_by: "test-device",
		};
		this.records.set(path, { meta, data });
		return { status: "ok", file: meta, unchanged: false };
	}

	async deleteFile(path: string, baseVersion?: number): Promise<DeleteFileResult> {
		this.deleteCalls.push(path);
		const existing = this.records.get(path);
		if (!existing || existing.meta.deleted === 1) {
			return { status: "ok", file: existing?.meta ?? null, alreadyDeleted: true };
		}
		if (baseVersion !== undefined && existing.meta.version !== baseVersion) {
			return { status: "conflict", current: existing.meta };
		}
		this.archiveRecord(existing);
		this.seq++;
		const meta: RemoteFileChange = {
			...existing.meta,
			version: existing.meta.version + 1,
			seq: this.seq,
			deleted: 1,
		};
		existing.meta = meta;
		return { status: "ok", file: meta, alreadyDeleted: false };
	}

	async moveFile(
		fromPath: string,
		toPath: string,
		expectedFromVersion?: number,
	): Promise<MoveFileResult> {
		this.moveCalls.push({ fromPath, toPath });
		const fromRec = this.records.get(fromPath);
		if (!fromRec || fromRec.meta.deleted === 1) {
			return { status: "conflict", current: fromRec?.meta ?? null };
		}
		if (expectedFromVersion !== undefined && fromRec.meta.version !== expectedFromVersion) {
			return { status: "conflict", current: fromRec.meta };
		}
		const existingTo = this.records.get(toPath);
		if (existingTo && existingTo.meta.deleted === 0) {
			return { status: "conflict", current: existingTo.meta };
		}

		this.archiveRecord(fromRec);
		this.seq++;
		const fromDeletedMeta: RemoteFileChange = {
			...fromRec.meta,
			version: fromRec.meta.version + 1,
			seq: this.seq,
			deleted: 1,
			updated_at: Date.now(),
			updated_by: "test-device",
		};
		this.records.set(fromPath, { meta: fromDeletedMeta, data: fromRec.data });

		this.seq++;
		const toMeta: RemoteFileChange = {
			path: toPath,
			sha256: fromRec.meta.sha256,
			size: fromRec.meta.size,
			content_type: fromRec.meta.content_type,
			version: existingTo ? existingTo.meta.version + 1 : 1,
			seq: this.seq,
			deleted: 0,
			updated_at: Date.now(),
			updated_by: "test-device",
		};
		this.records.set(toPath, { meta: toMeta, data: fromRec.data });
		return { status: "ok", from: fromDeletedMeta, to: toMeta };
	}

	async getRevisionText(path: string, version: number): Promise<string | null> {
		return this.revisions.get(`${path}@${version}`) ?? null;
	}
}

describe("SyncEngine", () => {
	it("ignores .obsidian and hardened unsafe path segments even when user ignore list is cleared", () => {
		expect(shouldIgnorePath(".obsidian/workspace.json", [".obsidian/"])).toBe(true);
		expect(shouldIgnorePath(".trash/old.md", [])).toBe(true);
		expect(shouldIgnorePath("Private/secret.md", ["Private/"])).toBe(true);
		expect(shouldIgnorePath("Notes/hello.md", [".obsidian/", "Private/"])).toBe(false);

		// Clearing ignoredPathsText must NOT allow .obsidian/ plugins, workspace, or config bypasses
		expect(shouldIgnorePath(".obsidian/plugins/evil/main.js", [])).toBe(true);
		expect(shouldIgnorePath(".obsidian/appearance.json", [])).toBe(true);
		expect(shouldIgnorePath(".obsidian/workspace.json", [])).toBe(true);

		// Hardened trailing dot/space, DEL/C1 controls, and Windows 8.3 short aliases in any segment
		expect(hasUnsafePathSegment(".obsidian./app.json")).toBe(true);
		expect(hasUnsafePathSegment(".obsidian /app.json")).toBe(true);
		expect(hasUnsafePathSegment("Notes/trailing./note.md")).toBe(true);
		expect(hasUnsafePathSegment("Notes/trailing /note.md")).toBe(true);
		expect(hasUnsafePathSegment("Notes/del\x7f.md")).toBe(true);
		expect(hasUnsafePathSegment("Notes/c1\u0085.md")).toBe(true);
		expect(hasUnsafePathSegment("Sub/OBSIDI~1/data.json")).toBe(true);
		expect(hasUnsafePathSegment("TRASH~1/note.md")).toBe(true);
		expect(hasUnsafePathSegment("Sub/_VERSI~2/note.md")).toBe(true);

		expect(shouldIgnorePath(".obsidian./app.json", [])).toBe(true);
		expect(shouldIgnorePath("Sub/TRASH~1/note.md", [])).toBe(true);
		expect(shouldIgnorePath("Sub/_versi~1/note.md", [])).toBe(true);
	});

	it("formats conflict copies cleanly", () => {
		const fixed = new Date(2026, 10, 20, 9, 5, 3);
		expect(buildConflictPath("Daily/2026-11-20.md", "iphone-16", fixed)).toBe(
			"Daily/2026-11-20 (conflict iphone-16 20261120-090503).md",
		);
	});

	it("pushes local notes, pulls AI MCP edits, propagates deletions, and preserves conflicts", async () => {
		const transport = new MemoryServerTransport();
		const vault = new MemoryVaultIO();
		vault.seed("Inbox/idea.md", "# Idea\nV1\n");
		vault.seed(".obsidian/app.json", "{}");

		const engine = new SyncEngine(vault, transport, {
			deviceId: "mac",
			ignoredPaths: [".obsidian/"],
		});

		// 1. Initial push
		let state: SyncState = { lastSeq: 0, syncedFiles: {} };
		let res = await engine.runSync(state);
		state = res.nextState;
		expect(res.stats.pushed).toBe(1);
		expect(transport.records.has(".obsidian/app.json")).toBe(false);
		expect(fromBuf(transport.records.get("Inbox/idea.md")!.data)).toBe("# Idea\nV1\n");

		// 2. AI updates Inbox/idea.md and creates AI/summary.md remotely
		await transport.applyRemote("Inbox/idea.md", "# Idea\nV2 by AI\n");
		await transport.applyRemote("AI/summary.md", "# Summary\n");

		res = await engine.runSync(state);
		state = res.nextState;
		expect(res.stats.pulled).toBe(2);
		expect(vault.readText("Inbox/idea.md")).toBe("# Idea\nV2 by AI\n");
		expect(vault.readText("AI/summary.md")).toBe("# Summary\n");

		// 3. Bidirectional conflict on Inbox/idea.md -> preserves conflict copy without losing edits
		await transport.applyRemote("Inbox/idea.md", "# Idea\nV3 remote AI\n");
		vault.seed("Inbox/idea.md", "# Idea\nV3 local user\n");

		res = await engine.runSync(state);
		state = res.nextState;
		expect(res.stats.conflicts).toBe(1);
		expect(vault.readText("Inbox/idea.md")).toBe("# Idea\nV3 remote AI\n");
		const conflictFiles = [...vault.files.keys()].filter((k) => k.includes("(conflict mac"));
		expect(conflictFiles).toHaveLength(1);
		const conflictPath = conflictFiles[0];
		expect(conflictPath).toBeDefined();
		expect(vault.readText(conflictPath!)).toBe("# Idea\nV3 local user\n");

		// 4. Local deletion propagates as remote tombstone
		await vault.remove("AI/summary.md");
		res = await engine.runSync(state);
		expect(res.stats.deletedRemote).toBe(1);
		expect(transport.records.get("AI/summary.md")!.meta.deleted).toBe(1);
	});

	it("prioritizes markdown notes, skips oversized files, and isolates per-file errors deterministically", async () => {
		const pushOrder: string[] = [];
		const baseTransport = new MemoryServerTransport();
		const transport: SyncTransport = {
			getChanges: (since) => baseTransport.getChanges(since),
			downloadFile: (p) => baseTransport.downloadFile(p),
			deleteFile: (p, v) => baseTransport.deleteFile(p, v),
			putFile: async (path, data, baseVersion) => {
				pushOrder.push(path);
				if (path === "Assets/broken.png") {
					throw new Error("Simulated transient upload failure");
				}
				return baseTransport.putFile(path, data, baseVersion);
			},
		};

		const vault = new MemoryVaultIO();
		vault.seed("Assets/huge.pdf", "pdf-placeholder");
		vault.seed("Assets/broken.png", "png-data");
		vault.seed("Notes/important.md", "# Important\n");

		// Intentionally delay reading Notes/important.md so Assets/broken.png finishes sha256Hex first
		const origReadBinary = vault.readBinary.bind(vault);
		vault.readBinary = async (path: string) => {
			if (path === "Notes/important.md") {
				await new Promise((r) => setTimeout(r, 25));
			}
			return origReadBinary(path);
		};

		vault.listEntries = async () => [
			{ path: "Assets/huge.pdf", size: 60 * 1024 * 1024 },
			{ path: "Assets/broken.png", size: 100 },
			{ path: "Notes/important.md", size: 12 },
		];

		const engine = new SyncEngine(vault, transport, {
			deviceId: "omen",
			ignoredPaths: [".obsidian/"],
			maxFileSizeBytes: 50 * 1024 * 1024,
		});

		const { nextState, stats } = await engine.runSync({ lastSeq: 0, syncedFiles: {} });
		expect(pushOrder[0]).toBe("Notes/important.md");
		expect(stats.pushed).toBe(1);
		expect(stats.skippedTooLarge).toBe(1);
		expect(stats.errors).toHaveLength(1);
		expect(stats.errors[0]?.path).toBe("Assets/broken.png");
		expect(nextState.syncedFiles["Notes/important.md"]?.version).toBe(1);
		expect(baseTransport.records.has("Assets/huge.pdf")).toBe(false);
	});

	it("emits connecting, pulling, pushing, and done progress events via onStatus", async () => {
		const transport = new MemoryServerTransport();
		await transport.applyRemote("Remote/from-ai.md", "# From AI\n");

		const vault = new MemoryVaultIO();
		vault.seed("Local/note.md", "# Local\n");

		const events: SyncProgressEvent[] = [];
		const engine = new SyncEngine(vault, transport, {
			deviceId: "omen",
			ignoredPaths: [".obsidian/"],
			onStatus: (ev) => events.push(ev),
		});

		await engine.runSync({ lastSeq: 0, syncedFiles: {} });
		expect(events.map((e) => e.phase)).toEqual(["connecting", "pulling", "pushing", "pushing", "done"]);
		expect(events[1]).toMatchObject({ phase: "pulling", current: 1, total: 1, currentPath: "Remote/from-ai.md" });
		expect(events[2]).toMatchObject({ phase: "pushing", current: 1, total: 2, currentPath: "Local/note.md" });
		expect(events[3]).toMatchObject({ phase: "pushing", current: 2, total: 2, currentPath: "Remote/from-ai.md" });
		expect(events[4]?.phase).toBe("done");
	});

	it("uses (localMtime, size) cache to skip re-reading unchanged files and detects mtime/size edits", async () => {
		const transport = new MemoryServerTransport();
		const vault = new MemoryVaultIO();
		vault.seed("Books/textbook.pdf", "initial-pdf-bytes", 1000);
		vault.listEntries = async () =>
			[...vault.files.entries()].map(([path, data]) => ({
				path,
				size: data.byteLength,
				mtime: vault.mtimes.get(path) ?? 1000,
			}));

		const engine = new SyncEngine(vault, transport, {
			deviceId: "omen",
			ignoredPaths: [".obsidian/"],
		});

		const first = await engine.runSync({ lastSeq: 0, syncedFiles: {} });
		expect(first.stats.pushed).toBe(1);
		expect(first.nextState.syncedFiles["Books/textbook.pdf"]?.localMtime).toBe(1000);
		expect(vault.readBinaryCalls).toEqual(["Books/textbook.pdf"]);

		// Second sync with unchanged mtime and size must NOT call readBinary
		vault.readBinaryCalls = [];
		const second = await engine.runSync(first.nextState);
		expect(second.stats.pushed).toBe(0);
		expect(vault.readBinaryCalls).toEqual([]);

		// Updating mtime + content triggers readBinary and push
		vault.seed("Books/textbook.pdf", "updated-pdf-bytes-v2", 2000);
		const third = await engine.runSync(second.nextState);
		expect(third.stats.pushed).toBe(1);
		expect(vault.readBinaryCalls).toEqual(["Books/textbook.pdf"]);
		expect(third.nextState.syncedFiles["Books/textbook.pdf"]?.localMtime).toBe(2000);
		expect(third.nextState.syncedFiles["Books/textbook.pdf"]?.version).toBe(2);
	});

	it("passes sha256/expectedSize and forwards chunk progress into onStatus events", async () => {
		const baseTransport = new MemoryServerTransport();
		const remoteMeta = await baseTransport.applyRemote("Remote/big.pdf", "remote-big-payload");

		let observedPutSha: string | undefined;
		let observedExpectedSize: number | undefined;
		const transport: SyncTransport = {
			getChanges: (since) => baseTransport.getChanges(since),
			deleteFile: (p, v) => baseTransport.deleteFile(p, v),
			downloadFile: async (path, options) => {
				observedExpectedSize = options?.expectedSize;
				options?.onChunkProgress?.(1, 2);
				options?.onChunkProgress?.(2, 2);
				return baseTransport.downloadFile(path, options);
			},
			putFile: async (path, data, baseVersion, options) => {
				observedPutSha = options?.sha256;
				options?.onChunkProgress?.(1, 3);
				options?.onChunkProgress?.(2, 3);
				options?.onChunkProgress?.(3, 3);
				return baseTransport.putFile(path, data, baseVersion, options);
			},
		};

		const vault = new MemoryVaultIO();
		vault.seed("Local/big.pdf", "local-big-payload", 500);
		const expectedSha = await sha256Hex(toBuf("local-big-payload"));

		const events: SyncProgressEvent[] = [];
		const engine = new SyncEngine(vault, transport, {
			deviceId: "omen",
			ignoredPaths: [".obsidian/"],
			onStatus: (ev) => events.push(ev),
		});

		await engine.runSync({ lastSeq: 0, syncedFiles: {} });
		expect(observedExpectedSize).toBe(remoteMeta.size);
		expect(observedPutSha).toBe(expectedSha);
		expect(events.some((e) => e.phase === "pulling" && e.chunkCurrent === 2 && e.chunkTotal === 2)).toBe(true);
		expect(events.some((e) => e.phase === "pushing" && e.chunkCurrent === 3 && e.chunkTotal === 3)).toBe(true);
	});

	it("performs non-overlapping 3-way auto-merge and reports conflicts on overlapping edits", () => {
		const base = "Line 1\nLine 2\nLine 3\nLine 4\n";
		const ours = "Line 1 (edited locally)\nLine 2\nLine 3\nLine 4\n";
		const theirs = "Line 1\nLine 2\nLine 3\nLine 4 (edited remotely)\n";
		const ok = threeWayMerge(base, ours, theirs);
		expect(ok).toEqual({
			hasConflict: false,
			merged: "Line 1 (edited locally)\nLine 2\nLine 3\nLine 4 (edited remotely)\n",
		});

		// Identical concurrent edit deduplicates cleanly
		const dup = threeWayMerge(base, "Line 1\nSame\nLine 3\nLine 4\n", "Line 1\nSame\nLine 3\nLine 4\n");
		expect(dup).toEqual({
			hasConflict: false,
			merged: "Line 1\nSame\nLine 3\nLine 4\n",
		});

		// Overlapping edits fail cleanly
		const clash = threeWayMerge(
			base,
			"Line 1\nLocal change\nLine 3\nLine 4\n",
			"Line 1\nRemote change\nLine 3\nLine 4\n",
		);
		expect(clash).toEqual({ hasConflict: true, merged: "" });
	});

	it("auto-merges non-overlapping concurrent markdown edits during sync without creating conflict copies", async () => {
		const transport = new MemoryServerTransport();
		const vault = new MemoryVaultIO();
		vault.seed("Notes/doc.md", "# Title\n\nTop paragraph\n\nMiddle paragraph\n\nBottom paragraph\n");

		const engine = new SyncEngine(vault, transport, {
			deviceId: "omen",
			ignoredPaths: [".obsidian/"],
		});

		// Initial baseline push
		let state = (await engine.runSync({ lastSeq: 0, syncedFiles: {} })).nextState;

		// Remote device edits bottom paragraph; local user edits top paragraph
		await transport.applyRemote(
			"Notes/doc.md",
			"# Title\n\nTop paragraph\n\nMiddle paragraph\n\nBottom paragraph (remote AI)\n",
		);
		vault.seed("Notes/doc.md", "# Title\n\nTop paragraph (local user)\n\nMiddle paragraph\n\nBottom paragraph\n");

		const res = await engine.runSync(state);
		expect(res.stats.merged).toBe(1);
		expect(res.stats.conflicts).toBe(0);
		expect(res.stats.pushed).toBe(0);
		const expectedMerged =
			"# Title\n\nTop paragraph (local user)\n\nMiddle paragraph\n\nBottom paragraph (remote AI)\n";
		expect(vault.readText("Notes/doc.md")).toBe(expectedMerged);
		expect(fromBuf(transport.records.get("Notes/doc.md")!.data)).toBe(expectedMerged);
		expect([...vault.files.keys()].some((k) => k.includes("(conflict"))).toBe(false);
	});

	it("moves renamed files on cloud with zero re-upload via pendingRenames and offline hash fallback", async () => {
		const transport = new MemoryServerTransport();
		const vault = new MemoryVaultIO();
		vault.listEntries = async () =>
			[...vault.files.entries()].map(([path, buf]) => ({
				path,
				size: buf.byteLength,
				mtime: vault.mtimes.get(path) ?? 1000,
			}));
		vault.seed("Inbox/old-name.md", "Unique payload for pending rename move!\n", 1000);
		vault.seed("Drafts/offline-old.md", "Unique payload for offline move detection!\n", 1000);

		const baselineEngine = new SyncEngine(vault, transport, {
			deviceId: "mac",
			ignoredPaths: [".obsidian/"],
		});
		let state = (await baselineEngine.runSync({ lastSeq: 0, syncedFiles: {} })).nextState;

		transport.putCalls = [];
		transport.deleteCalls = [];
		transport.moveCalls = [];

		// Simulate runtime rename for old-name.md and offline rename for offline-old.md
		await vault.remove("Inbox/old-name.md");
		vault.seed("Archive/new-name.md", "Unique payload for pending rename move!\n", 2000);

		await vault.remove("Drafts/offline-old.md");
		vault.seed("Published/offline-new.md", "Unique payload for offline move detection!\n", 2000);

		const moveEngine = new SyncEngine(vault, transport, {
			deviceId: "mac",
			ignoredPaths: [".obsidian/"],
			pendingRenames: new Map([["Inbox/old-name.md", "Archive/new-name.md"]]),
		});

		const res = await moveEngine.runSync(state);
		state = res.nextState;

		expect(res.stats.moved).toBe(2);
		expect(res.stats.pushed).toBe(0);
		expect(res.stats.deletedRemote).toBe(0);
		expect(state.lastSeq).toBe(transport.seq);
		expect(transport.putCalls).toEqual([]);
		expect(transport.deleteCalls).toEqual([]);
		expect(transport.moveCalls).toHaveLength(2);
		expect(transport.records.get("Inbox/old-name.md")!.meta.deleted).toBe(1);
		expect(transport.records.get("Archive/new-name.md")!.meta.deleted).toBe(0);
		expect(transport.records.get("Drafts/offline-old.md")!.meta.deleted).toBe(1);
		expect(transport.records.get("Published/offline-new.md")!.meta.deleted).toBe(0);
		expect(state.syncedFiles["Archive/new-name.md"]).toBeDefined();
		expect(state.syncedFiles["Published/offline-new.md"]).toBeDefined();
		expect(state.syncedFiles["Inbox/old-name.md"]).toBeUndefined();
		expect(state.syncedFiles["Drafts/offline-old.md"]).toBeUndefined();
	});

	it("unconditionally excludes all .obsidian and custom configDir paths", () => {
		const ignored = [".obsidian/"];
		expect(shouldIgnorePath(".obsidian/appearance.json", ignored)).toBe(true);
		expect(shouldIgnorePath(".obsidian/snippets/clean.css", ignored)).toBe(true);
		expect(shouldIgnorePath(".obsidian/themes/Minimal/theme.css", ignored)).toBe(true);
		expect(shouldIgnorePath(".obsidian/workspace.json", ignored)).toBe(true);
		expect(shouldIgnorePath(".obsidian/workspace-mobile.json", ignored)).toBe(true);
		expect(shouldIgnorePath(".obsidian/plugins/cloudflare-r2-sync/data.json", ignored)).toBe(true);
		expect(shouldIgnorePath(".Obsidian/plugins/cloudflare-r2-sync/data.json", ignored)).toBe(true);
		expect(
			shouldIgnorePath(".obsidian-custom/appearance.json", [], { configDir: ".obsidian-custom" }),
		).toBe(true);
		expect(shouldIgnorePath("OBSIDI~1/data.json", ignored)).toBe(true);
		expect(shouldIgnorePath("Notes/bad:stream.md", ignored)).toBe(true);
		expect(shouldIgnorePath("PRIVATE/secret.md", ["private/"])).toBe(true);
	});

	it("trips MassDeleteGuardError when deleting >=50% of >=10 tracked files unless allowMassDelete is set", async () => {
		const transport = new MemoryServerTransport();
		const vault = new MemoryVaultIO();
		for (let i = 1; i <= 10; i++) {
			vault.seed(`Notes/n${i}.md`, `Note ${i}\n`, 1000);
		}
		const engine = new SyncEngine(vault, transport, {
			deviceId: "mac",
			ignoredPaths: [".obsidian/"],
		});
		let state = (await engine.runSync({ lastSeq: 0, syncedFiles: {} })).nextState;

		// Remote deletes exactly 5/10 (50% inclusive!) -> should trip remote guard before deleting any local file
		for (let i = 1; i <= 5; i++) {
			transport.deleteRemoteDirectly(`Notes/n${i}.md`);
		}
		await expect(engine.runSync(state)).rejects.toBeInstanceOf(MassDeleteGuardError);
		expect(vault.files.size).toBe(10);

		// Re-run with allowMassDelete: true proceeds
		const forcedRemoteEngine = new SyncEngine(vault, transport, {
			deviceId: "mac",
			ignoredPaths: [".obsidian/"],
			allowMassDelete: true,
		});
		state = (await forcedRemoteEngine.runSync(state)).nextState;
		expect(vault.files.size).toBe(5);

		// Seed back to 10 tracked files and test local wipe guard at exact 50% (5/10)
		for (let i = 1; i <= 5; i++) {
			vault.seed(`Notes/m${i}.md`, `New ${i}\n`, 2000);
		}
		state = (await engine.runSync(state)).nextState;
		expect(Object.keys(state.syncedFiles)).toHaveLength(10);

		for (let i = 1; i <= 5; i++) {
			await vault.remove(`Notes/m${i}.md`);
		}
		await expect(engine.runSync(state)).rejects.toBeInstanceOf(MassDeleteGuardError);
		expect(transport.records.get("Notes/m1.md")!.meta.deleted).toBe(0);

		const forcedLocalEngine = new SyncEngine(vault, transport, {
			deviceId: "mac",
			ignoredPaths: [".obsidian/"],
			allowMassDelete: true,
		});
		await forcedLocalEngine.runSync(state);
		expect(transport.records.get("Notes/m1.md")!.meta.deleted).toBe(1);
	});

	it("re-checks local stat before overwriting so edits made during slow downloads are merged cleanly", async () => {
		const baseTransport = new MemoryServerTransport();
		const vault = new MemoryVaultIO();
		vault.seed("Notes/race.md", "Line 1\nLine 2\nLine 3\n", 1000);

		const baselineEngine = new SyncEngine(vault, baseTransport, {
			deviceId: "omen",
			ignoredPaths: [".obsidian/"],
		});
		const state = (await baselineEngine.runSync({ lastSeq: 0, syncedFiles: {} })).nextState;

		// Remote updates Line 3
		await baseTransport.applyRemote("Notes/race.md", "Line 1\nLine 2\nLine 3 (remote)\n");

		// Simulate user editing Line 1 right while downloadFile is in-flight
		const wrappedTransport: SyncTransport = {
			getChanges: (s) => baseTransport.getChanges(s),
			putFile: (p, d, b, o) => baseTransport.putFile(p, d, b, o),
			deleteFile: (p, b) => baseTransport.deleteFile(p, b),
			getRevisionText: (p, v) => baseTransport.getRevisionText(p, v),
			downloadFile: async (path, options) => {
				const buf = await baseTransport.downloadFile(path, options);
				if (path === "Notes/race.md") {
					vault.seed("Notes/race.md", "Line 1 (typed mid-download)\nLine 2\nLine 3\n", 5000);
				}
				return buf;
			},
		};

		const raceEngine = new SyncEngine(vault, wrappedTransport, {
			deviceId: "omen",
			ignoredPaths: [".obsidian/"],
		});
		const res = await raceEngine.runSync(state);
		expect(res.stats.merged).toBe(1);
		expect(res.stats.conflicts).toBe(0);
		expect(vault.readText("Notes/race.md")).toBe("Line 1 (typed mid-download)\nLine 2\nLine 3 (remote)\n");
	});

	it("defers pull/merge write when local file mtime/size changes during slow download or revision fetch without clobbering", async () => {
		const baseTransport = new MemoryServerTransport();
		const vault = new MemoryVaultIO();
		vault.seed("Notes/active.md", "Line 1\nLine 2\nLine 3\n", 1000);

		const baselineEngine = new SyncEngine(vault, baseTransport, {
			deviceId: "omen",
			ignoredPaths: [".obsidian/"],
		});
		const state = (await baselineEngine.runSync({ lastSeq: 0, syncedFiles: {} })).nextState;
		const seqAtV1 = state.lastSeq;

		// Both sides diverge; then user keeps editing while slow download runs
		await baseTransport.applyRemote("Notes/active.md", "Line 1\nLine 2\nLine 3 (remote)\n");
		vault.seed("Notes/active.md", "Line 1 (draft 1)\nLine 2\nLine 3\n", 2000);

		let injectEditDuringDownload = true;
		const slowTransport: SyncTransport = {
			getChanges: (s) => baseTransport.getChanges(s),
			putFile: (p, d, b, o) => baseTransport.putFile(p, d, b, o),
			deleteFile: (p, b) => baseTransport.deleteFile(p, b),
			getRevisionText: (p, v) => baseTransport.getRevisionText(p, v),
			downloadFile: async (path, options) => {
				const buf = await baseTransport.downloadFile(path, options);
				if (injectEditDuringDownload && path === "Notes/active.md") {
					injectEditDuringDownload = false;
					vault.seed("Notes/active.md", "Line 1 (draft 2 latest)\nLine 2\nLine 3\n", 6000);
				}
				return buf;
			},
		};

		const engine = new SyncEngine(vault, slowTransport, {
			deviceId: "omen",
			ignoredPaths: [".obsidian/"],
		});
		const firstAttempt = await engine.runSync(state);
		// Must preserve draft 2, must not advance lastSeq past remote change, must not push error
		expect(vault.readText("Notes/active.md")).toBe("Line 1 (draft 2 latest)\nLine 2\nLine 3\n");
		expect(firstAttempt.nextState.lastSeq).toBe(seqAtV1);
		expect(firstAttempt.stats.errors).toEqual([]);

		// Next sync cycle merges draft 2 cleanly with remote edit
		const retry = await engine.runSync(firstAttempt.nextState);
		expect(retry.stats.merged).toBe(1);
		expect(vault.readText("Notes/active.md")).toBe("Line 1 (draft 2 latest)\nLine 2\nLine 3 (remote)\n");
		expect(retry.nextState.lastSeq).toBeGreaterThan(seqAtV1);
	});

	it("aborts three-way merge before putFile/writeBinary if local stat changes during revision fetch", async () => {
		const baseTransport = new MemoryServerTransport();
		const vault = new MemoryVaultIO();
		vault.seed("Notes/merge-race.md", "Line 1\nLine 2\nLine 3\n", 1000);

		const baselineEngine = new SyncEngine(vault, baseTransport, {
			deviceId: "omen",
			ignoredPaths: [".obsidian/"],
		});
		const state = (await baselineEngine.runSync({ lastSeq: 0, syncedFiles: {} })).nextState;
		const seqAtV1 = state.lastSeq;

		await baseTransport.applyRemote("Notes/merge-race.md", "Line 1\nLine 2\nLine 3 (remote)\n");
		vault.seed("Notes/merge-race.md", "Line 1 (local v1)\nLine 2\nLine 3\n", 2000);
		baseTransport.putCalls = [];

		let injectEditInRevision = true;
		const revRaceTransport: SyncTransport = {
			getChanges: (s) => baseTransport.getChanges(s),
			downloadFile: (p, o) => baseTransport.downloadFile(p, o),
			putFile: (p, d, b, o) => baseTransport.putFile(p, d, b, o),
			deleteFile: (p, b) => baseTransport.deleteFile(p, b),
			getRevisionText: async (path, version) => {
				const text = await baseTransport.getRevisionText(path, version);
				if (injectEditInRevision && path === "Notes/merge-race.md") {
					injectEditInRevision = false;
					vault.seed("Notes/merge-race.md", "Line 1 (local v2 during rev)\nLine 2\nLine 3\n", 7000);
				}
				return text;
			},
		};

		const raceEngine = new SyncEngine(vault, revRaceTransport, {
			deviceId: "omen",
			ignoredPaths: [".obsidian/"],
		});
		const first = await raceEngine.runSync(state);
		expect(baseTransport.putCalls).toEqual([]);
		expect(first.nextState.lastSeq).toBe(seqAtV1);
		expect(vault.readText("Notes/merge-race.md")).toBe("Line 1 (local v2 during rev)\nLine 2\nLine 3\n");

		const second = await raceEngine.runSync(first.nextState);
		expect(second.stats.merged).toBe(1);
		expect(vault.readText("Notes/merge-race.md")).toBe(
			"Line 1 (local v2 during rev)\nLine 2\nLine 3 (remote)\n",
		);
	});

	it("transfers small files (<= 2 MiB) concurrently up to 4 while keeping large files sequential and lastSeq contiguous", async () => {
		const SMALL_LIMIT = 2 * 1024 * 1024;
		const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

		const vault1 = new MemoryVaultIO();
		for (let i = 1; i <= 6; i++) {
			vault1.seed(`Small/s${i}.md`, `Small note ${i}\n`, 1000);
		}
		const largeBuf = new Uint8Array(Math.floor(2.5 * 1024 * 1024));
		largeBuf.fill(65);
		vault1.files.set("Large/b1.bin", largeBuf.slice().buffer);
		vault1.mtimes.set("Large/b1.bin", 1000);
		vault1.files.set("Large/b2.bin", largeBuf.slice().buffer);
		vault1.mtimes.set("Large/b2.bin", 1000);
		vault1.listEntries = async () =>
			[...vault1.files.entries()].map(([path, data]) => ({
				path,
				size: data.byteLength,
				mtime: vault1.mtimes.get(path) ?? 1000,
			}));

		const baseTransport = new MemoryServerTransport();
		let smallPushInFlight = 0;
		let maxSmallPushInFlight = 0;
		let largePushInFlight = 0;
		let maxLargePushInFlight = 0;
		let smallPullInFlight = 0;
		let maxSmallPullInFlight = 0;
		let largePullInFlight = 0;
		let maxLargePullInFlight = 0;

		const instrumentedTransport: SyncTransport = {
			getChanges: (s) => baseTransport.getChanges(s),
			deleteFile: (p, b) => baseTransport.deleteFile(p, b),
			getRevisionText: (p, v) => baseTransport.getRevisionText(p, v),
			putFile: async (path, data, baseVersion, options) => {
				const isLarge = data.byteLength > SMALL_LIMIT;
				if (isLarge) {
					largePushInFlight++;
					maxLargePushInFlight = Math.max(maxLargePushInFlight, largePushInFlight);
					expect(smallPushInFlight).toBe(0);
					try {
						await delay(15);
						return await baseTransport.putFile(path, data, baseVersion, options);
					} finally {
						largePushInFlight--;
					}
				}
				smallPushInFlight++;
				maxSmallPushInFlight = Math.max(maxSmallPushInFlight, smallPushInFlight);
				try {
					// Stagger first item slightly so concurrent pushes complete out of seq order
					await delay(path.endsWith("s1.md") ? 45 : 15);
					return await baseTransport.putFile(path, data, baseVersion, options);
				} finally {
					smallPushInFlight--;
				}
			},
			downloadFile: async (path, options) => {
				const size = options?.expectedSize ?? 0;
				const isLarge = size > SMALL_LIMIT;
				if (isLarge) {
					largePullInFlight++;
					maxLargePullInFlight = Math.max(maxLargePullInFlight, largePullInFlight);
					expect(smallPullInFlight).toBe(0);
					try {
						await delay(15);
						return await baseTransport.downloadFile(path, options);
					} finally {
						largePullInFlight--;
					}
				}
				smallPullInFlight++;
				maxSmallPullInFlight = Math.max(maxSmallPullInFlight, smallPullInFlight);
				try {
					await delay(25);
					return await baseTransport.downloadFile(path, options);
				} finally {
					smallPullInFlight--;
				}
			},
		};

		const pushEngine = new SyncEngine(vault1, instrumentedTransport, {
			deviceId: "desktop",
			ignoredPaths: [".obsidian/"],
		});
		const pushRes = await pushEngine.runSync({ lastSeq: 0, syncedFiles: {} });
		expect(pushRes.stats.pushed).toBe(8);
		expect(pushRes.nextState.lastSeq).toBe(8);
		expect(maxSmallPushInFlight).toBeGreaterThan(1);
		expect(maxSmallPushInFlight).toBeLessThanOrEqual(4);
		expect(maxLargePushInFlight).toBe(1);

		const vault2 = new MemoryVaultIO();
		const pullEngine = new SyncEngine(vault2, instrumentedTransport, {
			deviceId: "laptop",
			ignoredPaths: [".obsidian/"],
		});
		const pullRes = await pullEngine.runSync({ lastSeq: 0, syncedFiles: {} });
		expect(pullRes.stats.pulled).toBe(8);
		expect(pullRes.nextState.lastSeq).toBe(8);
		expect(maxSmallPullInFlight).toBeGreaterThan(1);
		expect(maxSmallPullInFlight).toBeLessThanOrEqual(4);
		expect(maxLargePullInFlight).toBe(1);
	});

	it("skips local vault scan and uploads when mode is pull-only", async () => {
		const vault = new MemoryVaultIO();
		vault.seed("LocalOnly/unsynced.md", "draft content");
		let listEntriesCalled = false;
		let listFilesCalled = false;
		vault.listEntries = async () => {
			listEntriesCalled = true;
			return [{ path: "LocalOnly/unsynced.md", size: 13, mtime: 1000 }];
		};
		const origListFiles = vault.listFiles.bind(vault);
		vault.listFiles = async () => {
			listFilesCalled = true;
			return origListFiles();
		};

		const server = new MemoryServerTransport();
		await server.applyRemote("Inbox/from-mcp.md", "hello from ai", "mcp:owner");

		const engine = new SyncEngine(vault, server, {
			deviceId: "dev-1",
			ignoredPaths: [],
			mode: "pull-only",
		});

		const res = await engine.runSync({ lastSeq: 0, syncedFiles: {} });
		expect(listEntriesCalled).toBe(false);
		expect(listFilesCalled).toBe(false);
		expect(server.putCalls).toHaveLength(0);
		expect(server.deleteCalls).toHaveLength(0);
		expect(res.stats.pulled).toBe(1);
		expect(res.stats.pushed).toBe(0);
		expect(res.nextState.lastSeq).toBe(1);
		expect(vault.readText("Inbox/from-mcp.md")).toBe("hello from ai");
		expect(res.stats.changedFiles).toEqual([
			{ path: "Inbox/from-mcp.md", action: "pull" },
		]);
	});

	it("treats putFile 409 conflict with identical sha256 as idempotent success without downloading or creating conflict copies", async () => {
		const baseTransport = new MemoryServerTransport();
		const vault = new MemoryVaultIO();
		vault.seed("Assets/photo.png", "identical-png-bytes", 1000);
		const remoteMeta = await baseTransport.applyRemote("Assets/photo.png", "identical-png-bytes", "mac");

		let downloadCalls = 0;
		const retryConflictTransport: SyncTransport = {
			getChanges: async () => ({ latestSeq: 0, hasMore: false, changes: [] }),
			downloadFile: async (path, options) => {
				downloadCalls++;
				return baseTransport.downloadFile(path, options);
			},
			deleteFile: (p, b) => baseTransport.deleteFile(p, b),
			putFile: async () => ({ status: "conflict", current: remoteMeta }),
		};

		const engine = new SyncEngine(vault, retryConflictTransport, {
			deviceId: "mac",
			ignoredPaths: [],
		});
		const res = await engine.runSync({ lastSeq: 0, syncedFiles: {} });
		expect(downloadCalls).toBe(0);
		expect(res.stats.conflicts).toBe(0);
		expect(res.stats.errors).toEqual([]);
		expect(res.nextState.syncedFiles["Assets/photo.png"]?.version).toBe(remoteMeta.version);
		expect(res.nextState.lastSeq).toBe(remoteMeta.seq);
		expect([...vault.files.keys()]).toEqual(["Assets/photo.png"]);
	});

	it("checkpoints committed moves before local MassDeleteGuardError aborts step 2a", async () => {
		const transport = new MemoryServerTransport();
		const vault = new MemoryVaultIO();
		vault.listEntries = async () =>
			[...vault.files.entries()].map(([path, buf]) => ({
				path,
				size: buf.byteLength,
				mtime: vault.mtimes.get(path) ?? 1000,
			}));
		for (let i = 1; i <= 10; i++) {
			vault.seed(`Notes/n${i}.md`, `Unique note content #${i}\n`, 1000);
		}
		const baseEngine = new SyncEngine(vault, transport, { deviceId: "mac", ignoredPaths: [] });
		const state = (await baseEngine.runSync({ lastSeq: 0, syncedFiles: {} })).nextState;

		// Move n1 -> moved-n1, and delete n2..n7 (6/10 >= 50% triggers local MassDeleteGuardError)
		await vault.remove("Notes/n1.md");
		vault.seed("Notes/moved-n1.md", "Unique note content #1\n", 2000);
		for (let i = 2; i <= 7; i++) {
			await vault.remove(`Notes/n${i}.md`);
		}

		const checkpoints: SyncState[] = [];
		const guardedEngine = new SyncEngine(vault, transport, {
			deviceId: "mac",
			ignoredPaths: [],
			pendingRenames: new Map([["Notes/n1.md", "Notes/moved-n1.md"]]),
			onProgress: (s) => {
				checkpoints.push(s);
			},
		});

		await expect(guardedEngine.runSync(state)).rejects.toBeInstanceOf(MassDeleteGuardError);
		const lastCheckpoint = checkpoints.at(-1);
		expect(lastCheckpoint?.syncedFiles["Notes/moved-n1.md"]).toBeDefined();
		expect(lastCheckpoint?.syncedFiles["Notes/n1.md"]).toBeUndefined();
		expect(lastCheckpoint?.lastSeq).toBe(transport.seq);
	});

	it("allows pulls and remote deletions when blockUploads is set, and stops further pushes immediately on HTTP 507", async () => {
		const transport = new MemoryServerTransport();
		const vault = new MemoryVaultIO();
		vault.seed("Notes/keep.md", "v1", 1000);
		vault.seed("Notes/delete-me.md", "big-old-file", 1000);

		const initEngine = new SyncEngine(vault, transport, { deviceId: "mac", ignoredPaths: [] });
		const state = (await initEngine.runSync({ lastSeq: 0, syncedFiles: {} })).nextState;

		// Remote updates keep.md; locally user deletes delete-me.md and creates new-note.md while over quota
		await transport.applyRemote("Notes/keep.md", "v2 from remote");
		await vault.remove("Notes/delete-me.md");
		vault.seed("Notes/new-note.md", "blocked upload", 2000);
		transport.putCalls = [];
		transport.deleteCalls = [];

		const blockedEngine = new SyncEngine(vault, transport, {
			deviceId: "mac",
			ignoredPaths: [],
			blockUploads: true,
		});
		const blockedRes = await blockedEngine.runSync(state);
		expect(blockedRes.stats.pulled).toBe(1);
		expect(blockedRes.stats.deletedRemote).toBe(1);
		expect(blockedRes.stats.pushed).toBe(0);
		expect(blockedRes.stats.quotaBlocked).toBe(true);
		expect(vault.readText("Notes/keep.md")).toBe("v2 from remote");
		expect(transport.records.get("Notes/delete-me.md")?.meta.deleted).toBe(1);
		expect(transport.putCalls).toEqual([]);

		// Server HTTP 507 mid-push stops subsequent sequential uploads and invokes onQuotaExceeded
		const vault507 = new MemoryVaultIO();
		const bigA = new Uint8Array(3 * 1024 * 1024);
		bigA.fill(1);
		const bigB = new Uint8Array(3 * 1024 * 1024);
		bigB.fill(2);
		vault507.files.set("Large/a.bin", bigA.buffer);
		vault507.files.set("Large/b.bin", bigB.buffer);
		let putCount = 0;
		let quotaNotified = 0;
		const quotaTransport: SyncTransport = {
			getChanges: async () => ({ latestSeq: 0, hasMore: false, changes: [] }),
			downloadFile: async () => new ArrayBuffer(0),
			deleteFile: async () => ({ status: "ok", file: null, alreadyDeleted: true }),
			putFile: async () => {
				putCount++;
				throw new QuotaExceededApiError("Upload failed (507): R2 quota exceeded");
			},
		};
		const engine507 = new SyncEngine(vault507, quotaTransport, {
			deviceId: "mac",
			ignoredPaths: [],
			onQuotaExceeded: () => {
				quotaNotified++;
			},
		});
		const res507 = await engine507.runSync({ lastSeq: 0, syncedFiles: {} });
		expect(putCount).toBe(1);
		expect(quotaNotified).toBe(1);
		expect(res507.stats.quotaBlocked).toBe(true);
	});

	it("skips 3-way merge for forcePullPaths (explicit revision restore) so unwanted local edits are backed up rather than merged back", async () => {
		const transport = new MemoryServerTransport();
		const vault = new MemoryVaultIO();
		vault.seed("Notes/doc.md", "Line 1\nLine 2\nLine 3\n", 1000);

		const initEngine = new SyncEngine(vault, transport, { deviceId: "mac", ignoredPaths: [] });
		const state = (await initEngine.runSync({ lastSeq: 0, syncedFiles: {} })).nextState;

		// Remote restores an older revision changing Line 3; local user had unwanted edits on Line 1
		await transport.applyRemote("Notes/doc.md", "Line 1\nLine 2\nLine 3 (restored v1)\n");
		vault.seed("Notes/doc.md", "Line 1 (unwanted local edit)\nLine 2\nLine 3\n", 2000);
		transport.putCalls = [];

		const restoreEngine = new SyncEngine(vault, transport, {
			deviceId: "mac",
			ignoredPaths: [],
			forcePullPaths: new Set(["Notes/doc.md"]),
		});
		const res = await restoreEngine.runSync(state);
		expect(res.stats.merged).toBe(0);
		expect(res.stats.pulled).toBe(1);
		expect(res.stats.conflicts).toBe(1);
		expect(transport.putCalls).not.toContain("Notes/doc.md");
		expect(vault.readText("Notes/doc.md")).toBe("Line 1\nLine 2\nLine 3 (restored v1)\n");
		expect(fromBuf(transport.records.get("Notes/doc.md")!.data)).toBe(
			"Line 1\nLine 2\nLine 3 (restored v1)\n",
		);
		const backups = [...vault.files.keys()].filter((k) => k.includes("(conflict mac"));
		expect(backups).toHaveLength(1);
		expect(vault.readText(backups[0]!)).toBe("Line 1 (unwanted local edit)\nLine 2\nLine 3\n");
	});

	it("rejects non-UTF-8 bytes in 3-way merge and falls back to binary-safe conflict copy without U+FFFD corruption", async () => {
		const transport = new MemoryServerTransport();
		const vault = new MemoryVaultIO();
		vault.seed("Notes/legacy.txt", "Base line 1\nBase line 2\n", 1000);

		const initEngine = new SyncEngine(vault, transport, { deviceId: "mac", ignoredPaths: [] });
		const state = (await initEngine.runSync({ lastSeq: 0, syncedFiles: {} })).nextState;

		await transport.applyRemote("Notes/legacy.txt", "Base line 1\nBase line 2 (remote)\n");
		const invalidUtf8 = new Uint8Array([0xff, 0xfe, 0x80, 0x41, 0x0a]);
		vault.files.set("Notes/legacy.txt", invalidUtf8.slice().buffer);
		vault.mtimes.set("Notes/legacy.txt", 2000);

		const res = await initEngine.runSync(state);
		expect(res.stats.merged).toBe(0);
		expect(res.stats.conflicts).toBe(1);
		const conflictPath = [...vault.files.keys()].find((k) => k.includes("(conflict mac"));
		expect(conflictPath).toBeDefined();
		expect(Array.from(new Uint8Array(vault.files.get(conflictPath!)!))).toEqual(Array.from(invalidUtf8));
	});

	it("emits explicit log levels so filenames containing error/failed/失败 are not misclassified as errors", async () => {
		const transport = new MemoryServerTransport();
		const vault = new MemoryVaultIO();
		vault.seed("Notes/error-handling-failed-失败.md", "# Guide\n", 1000);

		const logs: Array<{ msg: string; level?: SyncLogLevel }> = [];
		const engine = new SyncEngine(vault, transport, {
			deviceId: "mac",
			ignoredPaths: [],
			onLog: (msg, level) => logs.push({ msg, level }),
		});

		await engine.runSync({ lastSeq: 0, syncedFiles: {} });
		const uploadLog = logs.find((l) => l.msg.includes("error-handling-failed-失败.md"));
		expect(uploadLog).toBeDefined();
		expect(uploadLog?.level).toBe("info");
	});

	it("skips onProgress checkpoint writes on 0-change pull-only catch-up syncs", async () => {
		const server = new MemoryServerTransport();
		const vault = new MemoryVaultIO();
		let checkpoints = 0;
		const engine = new SyncEngine(vault, server, {
			deviceId: "dev-1",
			ignoredPaths: [],
			mode: "pull-only",
			onProgress: () => {
				checkpoints++;
			},
		});

		const res = await engine.runSync({ lastSeq: 0, syncedFiles: {} });
		expect(res.stats.pulled).toBe(0);
		expect(checkpoints).toBe(0);
	});

	it("emits onTransfer start/progress/end for actual uploads and downloads, skips unchanged files, and ends cleanly on failure", async () => {
		const server = new MemoryServerTransport();
		const vault = new MemoryVaultIO();
		vault.seed("Docs/big.pdf", "A".repeat(4096), 1000);

		const events: SyncTransferEvent[] = [];
		const origPut = server.putFile.bind(server);
		server.putFile = async (path, data, baseVersion, options) => {
			options?.onChunkProgress?.(1, 2);
			return origPut(path, data, baseVersion, options);
		};

		const engine = new SyncEngine(vault, server, {
			deviceId: "dev-a",
			ignoredPaths: [],
			onTransfer: (ev) => events.push(ev),
		});

		// 1. Upload emits start -> progress -> end with exact sizeBytes
		const first = await engine.runSync({ lastSeq: 0, syncedFiles: {} });
		expect(events).toEqual([
			{ state: "start", direction: "upload", path: "Docs/big.pdf", sizeBytes: 4096 },
			{
				state: "progress",
				direction: "upload",
				path: "Docs/big.pdf",
				sizeBytes: 4096,
				chunkCurrent: 1,
				chunkTotal: 2,
			},
			{ state: "end", direction: "upload", path: "Docs/big.pdf", sizeBytes: 4096 },
		]);

		// 2. Re-sync with unchanged file must NOT emit any transfer events
		events.length = 0;
		await engine.runSync(first.nextState);
		expect(events).toEqual([]);

		// 3. Remote update triggers download start -> end, and failed download still emits end
		await server.applyRemote("Docs/big.pdf", "B".repeat(8192));
		const origDownload = server.downloadFile.bind(server);
		let failOnce = true;
		server.downloadFile = async (path, options) => {
			if (failOnce) {
				failOnce = false;
				throw new Error("Simulated transient download error");
			}
			return origDownload(path, options);
		};

		events.length = 0;
		const failedPull = await engine.runSync(first.nextState);
		expect(failedPull.stats.errors).toHaveLength(1);
		expect(events).toEqual([
			{ state: "start", direction: "download", path: "Docs/big.pdf", sizeBytes: 8192 },
			{ state: "end", direction: "download", path: "Docs/big.pdf", sizeBytes: 8192 },
		]);

		events.length = 0;
		const okPull = await engine.runSync(failedPull.nextState);
		expect(okPull.stats.pulled).toBe(1);
		expect(events).toEqual([
			{ state: "start", direction: "download", path: "Docs/big.pdf", sizeBytes: 8192 },
			{ state: "end", direction: "download", path: "Docs/big.pdf", sizeBytes: 8192 },
		]);
	});

	it("protects newly pulled files from remote deletion during vault.getFiles() index lag and ignores dotfiles", async () => {
		expect(shouldIgnorePath(".gitignore", [])).toBe(true);
		expect(shouldIgnorePath(".github/workflows/ci.yml", [])).toBe(true);

		const server = new MemoryServerTransport();
		await server.applyRemote("Inbox/new-from-remote.md", "fresh content");
		await server.applyRemote("Inbox/remove-me.md", "old content");

		const vault = new MemoryVaultIO();
		vault.seed("Inbox/remove-me.md", "old content", 1000);
		const initEngine = new SyncEngine(vault, server, { deviceId: "mac", ignoredPaths: [] });
		const state = (await initEngine.runSync({ lastSeq: 0, syncedFiles: {} })).nextState;

		await server.applyRemote("Inbox/lagged-pull.md", "brand new note");
		server.deleteRemoteDirectly("Inbox/remove-me.md");
		server.deleteCalls = [];

		// Simulate Obsidian's vault.getFiles() lagging behind adapter writes & deletes:
		// listEntries omits the newly pulled file and still includes the deleted file!
		vault.listEntries = async () => [
			{ path: "Inbox/new-from-remote.md", size: 13, mtime: vault.mtimes.get("Inbox/new-from-remote.md") ?? 1000 },
			{ path: "Inbox/remove-me.md", size: 11, mtime: 1000 },
		];

		const res = await initEngine.runSync(state);
		expect(res.stats.pulled).toBe(1);
		expect(res.stats.deletedLocal).toBe(1);
		expect(res.stats.deletedRemote).toBe(0);
		expect(res.stats.errors).toEqual([]);
		expect(server.deleteCalls).toEqual([]);
		expect(server.records.get("Inbox/lagged-pull.md")?.meta.deleted).toBe(0);
	});

	it("enforces strict pull-only mode even when ConcurrentLocalEditError defers a file or a mergeable file conflicts", async () => {
		const baseServer = new MemoryServerTransport();
		const vault = new MemoryVaultIO();
		vault.seed("Notes/doc.md", "Line 1\nLine 2\nLine 3\n", 1000);
		vault.seed("Notes/local-unsynced.md", "must not upload", 1000);

		const initEngine = new SyncEngine(vault, baseServer, { deviceId: "mac", ignoredPaths: [] });
		const state = (await initEngine.runSync({ lastSeq: 0, syncedFiles: {} })).nextState;

		// Setup both a mergeable conflict and an active edit during pull
		await baseServer.applyRemote("Notes/doc.md", "Line 1\nLine 2\nLine 3 (remote)\n");
		await baseServer.applyRemote("Notes/defer.md", "remote defer\n");
		vault.seed("Notes/doc.md", "Line 1 (local)\nLine 2\nLine 3\n", 2000);
		vault.seed("Notes/defer.md", "local defer 1\n", 2000);
		vault.seed("Notes/local-only-2.md", "never push in pull-only", 2000);
		baseServer.putCalls = [];
		baseServer.deleteCalls = [];

		const raceTransport: SyncTransport = {
			getChanges: (s) => baseServer.getChanges(s),
			putFile: (p, d, b, o) => baseServer.putFile(p, d, b, o),
			deleteFile: (p, b) => baseServer.deleteFile(p, b),
			getRevisionText: (p, v) => baseServer.getRevisionText(p, v),
			downloadFile: async (p, o) => {
				const buf = await baseServer.downloadFile(p, o);
				if (p === "Notes/defer.md") {
					vault.seed("Notes/defer.md", "local defer 2\n", 5000);
				}
				return buf;
			},
		};

		const pullOnlyEngine = new SyncEngine(vault, raceTransport, {
			deviceId: "mac",
			ignoredPaths: [],
			mode: "pull-only",
		});
		const res = await pullOnlyEngine.runSync(state);
		expect(baseServer.putCalls).toEqual([]);
		expect(baseServer.deleteCalls).toEqual([]);
		expect(res.stats.pushed).toBe(0);
		expect(res.stats.merged).toBe(0);
		expect(res.stats.conflicts).toBe(1);
		expect(baseServer.records.has("Notes/local-only-2.md")).toBe(false);
	});

	it("handles case-insensitive FS collisions without clobbering or deleting remote twins", async () => {
		const server = new MemoryServerTransport();
		await server.applyRemote("Notes/foo.md", "lower content");
		await server.applyRemote("Notes/Foo.md", "upper content");

		const vault = new MemoryVaultIO();
		vault.isCaseInsensitive = () => true;

		const engine = new SyncEngine(vault, server, { deviceId: "win", ignoredPaths: [] });
		const res = await engine.runSync({ lastSeq: 0, syncedFiles: {} });

		expect(res.stats.errors.some((e) => e.path === "Notes/foo.md" || e.path === "Notes/Foo.md")).toBe(true);
		expect(server.deleteCalls).toEqual([]);
		expect(server.records.get("Notes/foo.md")?.meta.deleted).toBe(0);
		expect(server.records.get("Notes/Foo.md")?.meta.deleted).toBe(0);
	});

	it("moves local case-only renames cleanly on case-insensitive filesystems without duplicate uploads or collisions", async () => {
		const server = new MemoryServerTransport();
		const vault = new MemoryVaultIO();
		vault.isCaseInsensitive = () => true;
		// Simulate NTFS/APFS case-insensitive exists() behavior
		vault.exists = async (path: string) => {
			const lower = path.toLowerCase();
			for (const key of vault.files.keys()) {
				if (key.toLowerCase() === lower) return true;
			}
			return false;
		};
		vault.listEntries = async () =>
			[...vault.files.entries()].map(([path, buf]) => ({
				path,
				size: buf.byteLength,
				mtime: vault.mtimes.get(path) ?? 1000,
			}));

		vault.seed("Notes/foo.md", "case-only rename payload\n", 1000);
		const engine = new SyncEngine(vault, server, { deviceId: "win", ignoredPaths: [] });
		const first = await engine.runSync({ lastSeq: 0, syncedFiles: {} });
		expect(first.stats.pushed).toBe(1);

		// Locally rename Notes/foo.md -> Notes/Foo.md (offline rename, no pendingRenames)
		await vault.remove("Notes/foo.md");
		vault.seed("Notes/Foo.md", "case-only rename payload\n", 2000);
		server.putCalls = [];
		server.deleteCalls = [];
		server.moveCalls = [];

		const second = await engine.runSync(first.nextState);
		expect(second.stats.moved).toBe(1);
		expect(second.stats.pushed).toBe(0);
		expect(second.stats.deletedRemote).toBe(0);
		expect(second.stats.errors).toEqual([]);
		expect(server.moveCalls).toEqual([{ fromPath: "Notes/foo.md", toPath: "Notes/Foo.md" }]);
		expect(second.nextState.syncedFiles["Notes/foo.md"]).toBeUndefined();
		expect(second.nextState.syncedFiles["Notes/Foo.md"]).toBeDefined();

		// Follow-up sync must remain completely clean with zero case collisions
		const third = await engine.runSync(second.nextState);
		expect(third.stats.errors).toEqual([]);
		expect(third.stats.pushed).toBe(0);
		expect(third.stats.moved).toBe(0);
		expect(third.stats.pulled).toBe(0);
	});

	it("protects locally moved files from remote deletion when uploads are quota-blocked", async () => {
		const server = new MemoryServerTransport();
		const vault = new MemoryVaultIO();
		vault.listEntries = async () =>
			[...vault.files.entries()].map(([path, buf]) => ({
				path,
				size: buf.byteLength,
				mtime: vault.mtimes.get(path) ?? 1000,
			}));
		vault.seed("Folder/old.md", "valuable renamed content\n", 1000);

		const initEngine = new SyncEngine(vault, server, { deviceId: "mac", ignoredPaths: [] });
		const state = (await initEngine.runSync({ lastSeq: 0, syncedFiles: {} })).nextState;

		await vault.remove("Folder/old.md");
		vault.seed("Archive/new.md", "valuable renamed content\n", 2000);
		server.deleteCalls = [];
		server.putCalls = [];

		const quotaEngine = new SyncEngine(vault, server, {
			deviceId: "mac",
			ignoredPaths: [],
			blockUploads: true,
		});
		const res = await quotaEngine.runSync(state);
		expect(res.stats.deletedRemote).toBe(0);
		expect(server.deleteCalls).toEqual([]);
		expect(server.records.get("Folder/old.md")?.meta.deleted).toBe(0);
	});

	it("deduplicates same-second conflict copies with -2 suffix and bounds long CJK filenames to <= 240 UTF-8 bytes", async () => {
		const longCjk = `笔记/${"超长中文标题测试".repeat(30)}.md`;
		const built = buildConflictPath(longCjk, "a".repeat(64), new Date(2026, 0, 1, 12, 0, 0));
		const filename = built.slice(built.lastIndexOf("/") + 1);
		expect(new TextEncoder().encode(filename).byteLength).toBeLessThanOrEqual(240);
		expect(filename.endsWith(".md")).toBe(true);

		// Same-second collision test
		const server = new MemoryServerTransport();
		const vault = new MemoryVaultIO();
		vault.seed("Notes/dup.md", "base", 1000);
		const initEngine = new SyncEngine(vault, server, { deviceId: "dev", ignoredPaths: [] });
		const state = (await initEngine.runSync({ lastSeq: 0, syncedFiles: {} })).nextState;

		// Pre-seed an existing conflict file for the current second
		const existingConflict = buildConflictPath("Notes/dup.md", "dev", new Date());
		vault.seed(existingConflict, "earlier conflict copy", 1500);

		await server.applyRemote("Notes/dup.md", "remote v2");
		vault.seed("Notes/dup.md", "local v2", 2000);
		await initEngine.runSync(state);

		expect(vault.readText(existingConflict)).toBe("earlier conflict copy");
		const conflictCopies = [...vault.files.keys()].filter((k) => k.includes("(conflict dev"));
		expect(conflictCopies.length).toBeGreaterThanOrEqual(2);
	});

	it("threeWayMerge enforces adjacent-hunk conflict, preserves CRLF/BOM, caps DP memory, and handles edge inputs", async () => {
		expect(isMergeableTextFile("a.md")).toBe(true);
		expect(isMergeableTextFile("a.yaml")).toBe(true);
		expect(isMergeableTextFile("a.png")).toBe(false);

		// Adjacent full-file delete + end append must conflict (not silently drop local delete)
		expect(threeWayMerge("a\nb", "", "a\nb\nc")).toEqual({ merged: "", hasConflict: true });
		// Consecutive line edits with 0 context lines must conflict
		expect(threeWayMerge("l1\nl2\nl3", "L1\nl2\nl3", "l1\nL2\nl3")).toEqual({
			merged: "",
			hasConflict: true,
		});

		// Majority CRLF preserved; single pasted CRLF doesn't flip LF file
		const crlfMerged = threeWayMerge(
			"L1\r\nL2\r\nL3\r\nL4\r\n",
			"L1 local\r\nL2\r\nL3\r\nL4\r\n",
			"L1\r\nL2\r\nL3\r\nL4 remote\r\n",
		);
		expect(crlfMerged).toEqual({
			hasConflict: false,
			merged: "L1 local\r\nL2\r\nL3\r\nL4 remote\r\n",
		});
		const mostlyLf = threeWayMerge(
			"L1\nL2\nL3\nL4\nL5\n",
			"L1 local\r\nL2\nL3\nL4\nL5\n",
			"L1\nL2\nL3\nL4\nL5 remote\n",
		);
		expect(mostlyLf.hasConflict).toBe(false);
		expect(mostlyLf.merged.includes("\r\n")).toBe(false);

		// Empty inputs & DP cell budget cap (> 250_000 cells -> conflict fallback without OOM)
		expect(threeWayMerge("", "local", "local")).toEqual({ merged: "local", hasConflict: false });
		const bigBase = Array.from({ length: 600 }, (_, i) => `b-${i}`).join("\n");
		const bigLocal = Array.from({ length: 600 }, (_, i) => `l-${i}`).join("\n");
		const bigRemote = Array.from({ length: 600 }, (_, i) => `r-${i}`).join("\n");
		expect(threeWayMerge(bigBase, bigLocal, bigRemote)).toEqual({ merged: "", hasConflict: true });

		// BOM preserved during SyncEngine 3-way merge, and getRevisionText error falls back to conflict copy
		const server = new MemoryServerTransport();
		const vault = new MemoryVaultIO();
		vault.seed("Notes/bom.md", "\uFEFFLine 1\nLine 2\nLine 3\n", 1000);
		const engine = new SyncEngine(vault, server, { deviceId: "mac", ignoredPaths: [] });
		let state = (await engine.runSync({ lastSeq: 0, syncedFiles: {} })).nextState;

		await server.applyRemote("Notes/bom.md", "\uFEFFLine 1\nLine 2\nLine 3 (remote)\n");
		vault.seed("Notes/bom.md", "\uFEFFLine 1 (local)\nLine 2\nLine 3\n", 2000);
		const mergeRes = await engine.runSync(state);
		state = mergeRes.nextState;
		expect(mergeRes.stats.merged).toBe(1);
		expect(vault.readText("Notes/bom.md")?.startsWith("\uFEFF")).toBe(true);

		// getRevisionText network failure falls back to conflict copy cleanly
		await server.applyRemote("Notes/bom.md", "\uFEFFLine 1 (local)\nLine 2\nLine 3 (remote v2)\n");
		vault.seed("Notes/bom.md", "\uFEFFLine 1 (local v2)\nLine 2\nLine 3 (remote)\n", 3000);
		const flakyRevTransport: SyncTransport = {
			getChanges: (s) => server.getChanges(s),
			downloadFile: (p, o) => server.downloadFile(p, o),
			putFile: (p, d, b, o) => server.putFile(p, d, b, o),
			deleteFile: (p, b) => server.deleteFile(p, b),
			getRevisionText: async () => {
				throw new Error("Simulated 502 on revision fetch");
			},
		};
		const fallbackEngine = new SyncEngine(vault, flakyRevTransport, { deviceId: "mac", ignoredPaths: [] });
		const fbRes = await fallbackEngine.runSync(state);
		expect(fbRes.stats.errors).toEqual([]);
		expect(fbRes.stats.conflicts).toBe(1);
	});

	it("isolates checkpoint errors, avoids mutating caller state, handles Windows-illegal filenames, collapses chained renames, and ignores remote folder renames in mass-delete guard", async () => {
		expect(hasWindowsIllegalPathSegment("Notes/What?.md")).toBe(true);
		expect(hasWindowsIllegalPathSegment("Notes/CON.md")).toBe(true);
		expect(hasWindowsIllegalPathSegment("Notes/normal.md")).toBe(false);

		const server = new MemoryServerTransport();
		const vault = new MemoryVaultIO();
		vault.listEntries = async () =>
			[...vault.files.entries()].map(([path, buf]) => ({
				path,
				size: buf.byteLength,
				mtime: vault.mtimes.get(path) ?? 1000,
			}));

		// Seed 10 notes
		for (let i = 1; i <= 10; i++) {
			vault.seed(`OldDir/note-${i}.md`, `Unique body ${i}\n`, 1000);
		}
		let checkpointCalls = 0;
		const engine = new SyncEngine(vault, server, {
			deviceId: "mac",
			ignoredPaths: [],
			onProgress: async () => {
				checkpointCalls++;
				if (checkpointCalls === 1) {
					throw new Error("Transient data.json write error");
				}
			},
		});
		const initialState: SyncState = { lastSeq: 0, syncedFiles: {} };
		const first = await engine.runSync(initialState);
		expect(first.stats.pushed).toBe(10);
		expect(checkpointCalls).toBeGreaterThanOrEqual(2);
		expect(Object.keys(initialState.syncedFiles)).toHaveLength(0);

		// Remote folder rename of 8/10 files (same sha256) must NOT trip MassDeleteGuardError
		for (let i = 1; i <= 8; i++) {
			server.deleteRemoteDirectly(`OldDir/note-${i}.md`);
			await server.applyRemote(`NewDir/note-${i}.md`, `Unique body ${i}\n`);
		}
		const renamePullRes = await engine.runSync(first.nextState);
		expect(renamePullRes.stats.deletedLocal).toBe(8);
		expect(renamePullRes.stats.pulled).toBe(8);

		// Transitive pendingRenames A -> B -> C collapses to single moveFile(A, C)
		server.moveCalls = [];
		await vault.remove("OldDir/note-9.md");
		vault.seed("Archive/final-9.md", "Unique body 9\n", 3000);
		const chainEngine = new SyncEngine(vault, server, {
			deviceId: "mac",
			ignoredPaths: [],
			pendingRenames: new Map([
				["OldDir/note-9.md", "Temp/mid-9.md"],
				["Temp/mid-9.md", "Archive/final-9.md"],
			]),
		});
		const chainRes = await chainEngine.runSync(renamePullRes.nextState);
		expect(chainRes.stats.moved).toBe(1);
		expect(server.moveCalls).toEqual([{ fromPath: "OldDir/note-9.md", toPath: "Archive/final-9.md" }]);

		// Windows-illegal filename failing writeBinary logs error without wedging lastSeq
		await server.applyRemote("Notes/What?.md", "question content");
		await server.applyRemote("Notes/valid.md", "valid content");
		const origWrite = vault.writeBinary.bind(vault);
		vault.writeBinary = async (p, d) => {
			if (p.includes("?")) throw new Error("EINVAL: invalid filename on Windows");
			return origWrite(p, d);
		};
		const winRes = await engine.runSync(chainRes.nextState);
		expect(winRes.stats.pulled).toBe(1);
		expect(winRes.stats.errors.some((e) => e.path === "Notes/What?.md")).toBe(true);
		expect(winRes.nextState.lastSeq).toBe(server.seq);
	});

	it("handles multi-page getChanges pagination, remote-delete-vs-local-modify, and oversized 409 push conflict", async () => {
		const server = new MemoryServerTransport();
		const vault = new MemoryVaultIO();
		vault.seed("Notes/keep-local.md", "v1", 1000);
		const init = await new SyncEngine(vault, server, { deviceId: "mac", ignoredPaths: [] }).runSync({
			lastSeq: 0,
			syncedFiles: {},
		});

		// Remote deletes keep-local.md while local modifies it -> local survives and re-uploads
		server.deleteRemoteDirectly("Notes/keep-local.md");
		vault.seed("Notes/keep-local.md", "v2 local edit", 2000);
		await server.applyRemote("Notes/page1.md", "p1");
		await server.applyRemote("Notes/page2.md", "p2");

		// Multi-page transport returning 1 change per page + non-advancing guard
		const pagedTransport: SyncTransport = {
			getChanges: async (since) => {
				const all = (await server.getChanges(since)).changes;
				const first = all[0];
				if (!first) return { latestSeq: server.seq, hasMore: false, changes: [] };
				return {
					latestSeq: server.seq,
					hasMore: all.length > 1,
					changes: [first],
				};
			},
			downloadFile: (p, o) => server.downloadFile(p, o),
			putFile: (p, d, b, o) => server.putFile(p, d, b, o),
			deleteFile: (p, b) => server.deleteFile(p, b),
		};

		const pagedEngine = new SyncEngine(vault, pagedTransport, { deviceId: "mac", ignoredPaths: [] });
		const res = await pagedEngine.runSync(init.nextState);
		expect(res.stats.pulled).toBe(2);
		expect(res.stats.pushed).toBe(1);
		expect(vault.readText("Notes/keep-local.md")).toBe("v2 local edit");
		expect(server.records.get("Notes/keep-local.md")?.meta.deleted).toBe(0);

		// Oversized 409 conflict during push must NOT call downloadFile
		let downloadCalled = false;
		const bigConflictTransport: SyncTransport = {
			getChanges: async () => ({ latestSeq: 0, hasMore: false, changes: [] }),
			downloadFile: async () => {
				downloadCalled = true;
				return new ArrayBuffer(0);
			},
			deleteFile: async () => ({ status: "ok", file: null, alreadyDeleted: true }),
			putFile: async () => ({
				status: "conflict",
				current: {
					path: "Notes/small.md",
					sha256: "f".repeat(64),
					size: 100 * 1024 * 1024,
					content_type: "application/octet-stream",
					version: 2,
					seq: 99,
					deleted: 0,
					updated_at: 1000,
					updated_by: "other",
				},
			}),
		};
		const smallVault = new MemoryVaultIO();
		smallVault.seed("Notes/small.md", "tiny local", 1000);
		const cappedEngine = new SyncEngine(smallVault, bigConflictTransport, {
			deviceId: "mac",
			ignoredPaths: [],
			maxFileSizeBytes: 10 * 1024 * 1024,
		});
		const cappedRes = await cappedEngine.runSync({ lastSeq: 0, syncedFiles: {} });
		expect(downloadCalled).toBe(false);
		expect(cappedRes.stats.skippedTooLarge).toBe(1);
	});
});
