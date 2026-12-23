import { hasUnsafePathSegment, normalizeVaultRelPath } from "./sync-engine";
import type { LocalFileEntry, SyncVaultIO, SyncVaultStat } from "./sync-types";

const INTERNAL_WRITE_TTL_MS = 3_500;

interface InternalWriteRecord {
	until: number;
	inFlight: number;
	size?: number;
	mtime?: number;
	deleted?: boolean;
}

export class InternalWriteTracker {
	private writes = new Map<string, InternalWriteRecord>();
	private lowerIndex = new Map<string, string>();

	private pruneExpired(now: number): void {
		if (this.writes.size <= 200) return;
		for (const [k, rec] of this.writes.entries()) {
			if (rec.inFlight <= 0 && rec.until <= now) {
				this.deleteKey(k);
			}
		}
	}

	private deleteKey(key: string): void {
		this.writes.delete(key);
		const lower = key.toLowerCase();
		if (this.lowerIndex.get(lower) === key) {
			this.lowerIndex.delete(lower);
		}
	}

	private lookup(normalized: string): { key: string; rec: InternalWriteRecord; exact: boolean } | null {
		const exactRec = this.writes.get(normalized);
		if (exactRec) {
			return { key: normalized, rec: exactRec, exact: true };
		}
		const altKey = this.lowerIndex.get(normalized.toLowerCase());
		if (!altKey) return null;
		const altRec = this.writes.get(altKey);
		if (!altRec) {
			this.lowerIndex.delete(normalized.toLowerCase());
			return null;
		}
		return { key: altKey, rec: altRec, exact: false };
	}

	mark(path: string, meta?: { size?: number; mtime?: number; deleted?: boolean }): void {
		const normalized = normalizeVaultRelPath(path);
		const now = Date.now();
		this.pruneExpired(now);
		const existing = this.writes.get(normalized);
		this.writes.set(normalized, {
			until: now + INTERNAL_WRITE_TTL_MS,
			inFlight: existing?.inFlight ?? 0,
			...meta,
		});
		this.lowerIndex.set(normalized.toLowerCase(), normalized);
	}

	begin(path: string, meta?: { size?: number; deleted?: boolean }): void {
		const normalized = normalizeVaultRelPath(path);
		const now = Date.now();
		this.pruneExpired(now);
		const existing = this.writes.get(normalized);
		this.writes.set(normalized, {
			until: Number.POSITIVE_INFINITY,
			inFlight: (existing?.inFlight ?? 0) + 1,
			...meta,
		});
		this.lowerIndex.set(normalized.toLowerCase(), normalized);
	}

	finish(
		path: string,
		succeeded: boolean,
		meta?: { size?: number; mtime?: number; deleted?: boolean },
	): void {
		const normalized = normalizeVaultRelPath(path);
		const existing = this.writes.get(normalized);
		if (!existing) {
			if (succeeded) {
				this.mark(normalized, meta);
			}
			return;
		}
		const remaining = Math.max(0, existing.inFlight - 1);
		if (!succeeded) {
			if (remaining === 0) {
				this.deleteKey(normalized);
			} else {
				existing.inFlight = remaining;
			}
			return;
		}
		this.writes.set(normalized, {
			until: remaining > 0 ? Number.POSITIVE_INFINITY : Date.now() + INTERNAL_WRITE_TTL_MS,
			inFlight: remaining,
			...meta,
		});
		this.lowerIndex.set(normalized.toLowerCase(), normalized);
	}

	isInternalPath(path: string): boolean {
		const normalized = normalizeVaultRelPath(path);
		const found = this.lookup(normalized);
		if (!found) return false;
		const { key, rec } = found;
		if (rec.inFlight > 0 || Date.now() <= rec.until) return true;
		this.deleteKey(key);
		return false;
	}

	isInternalFile(
		file: { path: string; stat?: { size: number; mtime: number } },
		eventType: "write" | "delete",
	): boolean {
		const normalized = normalizeVaultRelPath(file.path);
		const found = this.lookup(normalized);
		if (!found) return false;
		const { key, rec, exact } = found;
		if (rec.inFlight <= 0 && Date.now() > rec.until) {
			this.deleteKey(key);
			return false;
		}
		if (eventType === "delete") {
			return rec.deleted === true;
		}
		if (rec.deleted) {
			// User recreated the file after a sync delete; do not suppress.
			if (rec.inFlight <= 0) {
				this.deleteKey(key);
			}
			return false;
		}
		// Case-variant fallback requires matching stat to avoid suppressing distinct sibling files on case-sensitive FS.
		if (!exact) {
			if (!file.stat || rec.size === undefined || file.stat.size !== rec.size) {
				return false;
			}
			if (rec.mtime !== undefined && file.stat.mtime > rec.mtime) {
				return false;
			}
			return true;
		}
		if (file.stat) {
			if (rec.size !== undefined && file.stat.size !== rec.size) {
				if (rec.inFlight <= 0) {
					this.deleteKey(key);
				}
				return false;
			}
			if (rec.mtime !== undefined && file.stat.mtime > rec.mtime) {
				if (rec.inFlight <= 0) {
					this.deleteKey(key);
				}
				return false;
			}
		}
		return true;
	}
}

export interface VaultAdapterLike {
	exists(path: string): Promise<boolean>;
	mkdir(path: string): Promise<void>;
	list(path: string): Promise<{ files: string[]; folders: string[] }>;
	stat(path: string): Promise<{ type: "file" | "folder"; size: number; mtime: number } | null>;
	readBinary(path: string): Promise<ArrayBuffer>;
	writeBinary(path: string, data: ArrayBuffer): Promise<void>;
	remove(path: string): Promise<void>;
	rmdir(path: string, recursive: boolean): Promise<void>;
}

export interface VaultIOBackend {
	adapter: VaultAdapterLike;
	configDir?: string;
	getFiles(): Array<{ path: string; stat: { size: number; mtime: number } }>;
}

export function createObsidianVaultIO(
	backend: VaultIOBackend,
	tracker: InternalWriteTracker,
): SyncVaultIO {
	const adapter = backend.adapter;
	const rawConfigDir = normalizeVaultRelPath(backend.configDir || "").replace(/\/+$/, "");
	const configDir = rawConfigDir && rawConfigDir !== "." ? rawConfigDir : ".obsidian";
	const configDirLower = configDir.toLowerCase();
	const inflightDirs = new Map<string, Promise<void>>();
	const activeParentWrites = new Map<string, number>();
	let cachedCaseInsensitive: boolean | null = null;

	const isBlockedVaultPath = (rawPath: string): boolean => {
		const normalized = normalizeVaultRelPath(rawPath);
		if (!normalized || normalized.endsWith("/") || hasUnsafePathSegment(normalized)) {
			return true;
		}
		const lower = normalized.toLowerCase();
		if (
			lower === configDirLower ||
			lower.startsWith(`${configDirLower}/`) ||
			lower === ".obsidian" ||
			lower.startsWith(".obsidian/")
		) {
			return true;
		}
		return false;
	};

	const assertSafePath = (rawPath: string, operation: "read" | "write" | "delete"): string => {
		if (isBlockedVaultPath(rawPath)) {
			throw new Error(`Blocked unsafe vault ${operation} access to protected path: ${rawPath}`);
		}
		return normalizeVaultRelPath(rawPath);
	};

	const parentDirsOf = (path: string): string[] => {
		const idx = path.lastIndexOf("/");
		if (idx <= 0) return [];
		const parts = path.slice(0, idx).split("/");
		const dirs: string[] = [];
		let cur = "";
		for (const part of parts) {
			if (!part) continue;
			cur = cur ? `${cur}/${part}` : part;
			dirs.push(cur);
		}
		return dirs;
	};

	const ensureDirOnce = async (dir: string): Promise<void> => {
		const pending = inflightDirs.get(dir);
		if (pending) return pending;
		const task = (async () => {
			if (await adapter.exists(dir)) return;
			try {
				await adapter.mkdir(dir);
			} catch (err) {
				if (!(await adapter.exists(dir))) {
					throw err;
				}
			}
		})().finally(() => {
			inflightDirs.delete(dir);
		});
		inflightDirs.set(dir, task);
		return task;
	};

	const ensureParentDir = async (localPath: string) => {
		for (const dir of parentDirsOf(localPath)) {
			await ensureDirOnce(dir);
		}
	};

	const cleanupEmptyParentDirs = async (localPath: string) => {
		let idx = localPath.lastIndexOf("/");
		while (idx > 0) {
			const dir = localPath.slice(0, idx);
			const dirLower = dir.toLowerCase();
			if (
				!dir ||
				dir === "." ||
				dirLower === configDirLower ||
				dirLower === ".obsidian" ||
				dirLower === ".trash"
			) {
				break;
			}
			if (inflightDirs.has(dir) || (activeParentWrites.get(dir) ?? 0) > 0) {
				break;
			}
			try {
				const listed = await adapter.list(dir);
				if (
					listed.files.length === 0 &&
					listed.folders.length === 0 &&
					!inflightDirs.has(dir) &&
					(activeParentWrites.get(dir) ?? 0) === 0
				) {
					await adapter.rmdir(dir, false);
				} else {
					break;
				}
			} catch {
				break;
			}
			idx = dir.lastIndexOf("/");
		}
	};

	const buildAllEntries = async (): Promise<LocalFileEntry[]> =>
		backend
			.getFiles()
			.filter((f) => !isBlockedVaultPath(f.path))
			.map((f) => ({
				path: normalizeVaultRelPath(f.path),
				size: f.stat.size,
				mtime: f.stat.mtime,
			}));

	const detectCaseInsensitive = async (): Promise<boolean> => {
		if (cachedCaseInsensitive !== null) return cachedCaseInsensitive;
		try {
			const probe = configDir;
			const alt = probe.toUpperCase();
			if (probe !== alt && (await adapter.exists(probe))) {
				const altExists = await adapter.exists(alt);
				if (!altExists) {
					cachedCaseInsensitive = false;
					return false;
				}
				const rootList = await adapter.list("").catch(() => null);
				const hasLiteralAlt = rootList?.folders.some(
					(f) => normalizeVaultRelPath(f).replace(/\/+$/, "") === alt,
				);
				cachedCaseInsensitive = !hasLiteralAlt;
				return cachedCaseInsensitive;
			}
		} catch {
			// Fall back safely when adapter does not support root probing
		}
		cachedCaseInsensitive = false;
		return false;
	};

	return {
		listFiles: async () => (await buildAllEntries()).map((e) => e.path),
		listEntries: async () => buildAllEntries(),
		isCaseInsensitive: () => detectCaseInsensitive(),
		stat: async (path: string) => {
			if (isBlockedVaultPath(path)) return null;
			const st = await adapter.stat(normalizeVaultRelPath(path));
			return st && st.type === "file" ? { size: st.size, mtime: st.mtime } : null;
		},
		exists: async (path: string) => {
			if (isBlockedVaultPath(path)) return false;
			return adapter.exists(normalizeVaultRelPath(path));
		},
		readBinary: async (path: string) => {
			const safePath = assertSafePath(path, "read");
			return adapter.readBinary(safePath);
		},
		writeBinary: async (path: string, data: ArrayBuffer): Promise<SyncVaultStat | null> => {
			const safePath = assertSafePath(path, "write");
			const ancestors = parentDirsOf(safePath);
			for (const dir of ancestors) {
				activeParentWrites.set(dir, (activeParentWrites.get(dir) ?? 0) + 1);
			}
			tracker.begin(safePath, { size: data.byteLength });
			let succeeded = false;
			try {
				await ensureParentDir(safePath);
				try {
					await adapter.writeBinary(safePath, data);
				} catch (err) {
					const parentDir = ancestors.at(-1);
					if (parentDir && !(await adapter.exists(parentDir))) {
						await ensureParentDir(safePath);
						await adapter.writeBinary(safePath, data);
					} else {
						throw err;
					}
				}
				succeeded = true;
				const afterSt = await adapter.stat(safePath).catch(() => null);
				const stat =
					afterSt?.type === "file" ? { size: afterSt.size, mtime: afterSt.mtime } : null;
				tracker.finish(safePath, true, {
					size: stat ? stat.size : data.byteLength,
					...(stat ? { mtime: stat.mtime } : {}),
				});
				return stat;
			} finally {
				if (!succeeded) {
					tracker.finish(safePath, false);
				}
				for (const dir of ancestors) {
					const nextCount = (activeParentWrites.get(dir) ?? 1) - 1;
					if (nextCount <= 0) {
						activeParentWrites.delete(dir);
					} else {
						activeParentWrites.set(dir, nextCount);
					}
				}
			}
		},
		remove: async (path: string) => {
			const safePath = assertSafePath(path, "delete");
			tracker.begin(safePath, { deleted: true });
			let succeeded = false;
			try {
				if (await adapter.exists(safePath)) {
					await adapter.remove(safePath);
					await cleanupEmptyParentDirs(safePath);
				}
				succeeded = true;
				tracker.finish(safePath, true, { deleted: true });
			} finally {
				if (!succeeded) {
					tracker.finish(safePath, false);
				}
			}
		},
	};
}
