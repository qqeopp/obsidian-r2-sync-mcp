import {
	hasUnsafePathSegment,
	type LocalFileEntry,
	normalizeVaultRelPath,
	type SyncVaultIO,
} from "./sync-engine";

const INTERNAL_WRITE_TTL_MS = 10_000;

interface InternalWriteRecord {
	until: number;
	size?: number;
	mtime?: number;
	deleted?: boolean;
}

export class InternalWriteTracker {
	private writes = new Map<string, InternalWriteRecord>();

	mark(path: string, meta?: { size?: number; mtime?: number; deleted?: boolean }): void {
		const normalized = normalizeVaultRelPath(path);
		const now = Date.now();
		if (this.writes.size > 200) {
			for (const [k, rec] of this.writes.entries()) {
				if (rec.until <= now) this.writes.delete(k);
			}
		}
		this.writes.set(normalized, {
			until: now + INTERNAL_WRITE_TTL_MS,
			...meta,
		});
	}

	isInternalPath(path: string): boolean {
		const normalized = normalizeVaultRelPath(path);
		const rec = this.writes.get(normalized);
		if (!rec) return false;
		if (Date.now() <= rec.until) return true;
		this.writes.delete(normalized);
		return false;
	}

	isInternalFile(
		file: { path: string; stat?: { size: number; mtime: number } },
		eventType: "write" | "delete",
	): boolean {
		const normalized = normalizeVaultRelPath(file.path);
		const rec = this.writes.get(normalized);
		if (!rec) return false;
		if (Date.now() > rec.until) {
			this.writes.delete(normalized);
			return false;
		}
		if (eventType === "delete") {
			return rec.deleted === true;
		}
		if (rec.deleted) {
			// User recreated the file after a sync delete; do not suppress.
			this.writes.delete(normalized);
			return false;
		}
		if (file.stat) {
			if (rec.size !== undefined && file.stat.size !== rec.size) {
				this.writes.delete(normalized);
				return false;
			}
			if (rec.mtime !== undefined && file.stat.mtime > rec.mtime) {
				this.writes.delete(normalized);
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

	const toLocalPath = (canonicalPath: string): string => {
		if (configDir !== ".obsidian") {
			if (canonicalPath === ".obsidian") return configDir;
			if (canonicalPath.startsWith(".obsidian/")) {
				return `${configDir}${canonicalPath.slice(".obsidian".length)}`;
			}
		}
		return canonicalPath;
	};

	const toCanonicalConfigPath = (localPath: string): string => {
		const normalized = normalizeVaultRelPath(localPath);
		if (configDir !== ".obsidian") {
			if (normalized === configDir) return ".obsidian";
			if (normalized.startsWith(`${configDir}/`)) {
				return `.obsidian${normalized.slice(configDir.length)}`;
			}
		}
		return normalized;
	};

	const isBlockedVaultPath = (rawPath: string): boolean => {
		const normalized = normalizeVaultRelPath(rawPath);
		if (!normalized || normalized.endsWith("/") || hasUnsafePathSegment(normalized)) {
			return true;
		}
		const localPath = toLocalPath(normalized);
		const canonicalPath = toCanonicalConfigPath(normalized);
		const localLower = localPath.toLowerCase();
		const canonicalLower = canonicalPath.toLowerCase();

		const inLocalConfig =
			localLower === configDirLower || localLower.startsWith(`${configDirLower}/`);
		const inCanonicalConfig =
			canonicalLower === ".obsidian" || canonicalLower.startsWith(".obsidian/");

		// Unconditionally block plugins/ and plugin data.json regardless of user ignore settings.
		if (
			localLower === `${configDirLower}/plugins` ||
			localLower.startsWith(`${configDirLower}/plugins/`) ||
			canonicalLower === ".obsidian/plugins" ||
			canonicalLower.startsWith(".obsidian/plugins/")
		) {
			return true;
		}
		if (
			localLower === `${configDirLower}/data.json` ||
			canonicalLower === ".obsidian/data.json" ||
			((inLocalConfig || inCanonicalConfig) &&
				(localLower.endsWith("/data.json") || canonicalLower.endsWith("/data.json")))
		) {
			return true;
		}
		if (inLocalConfig || inCanonicalConfig) {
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

	const markWritten = (
		canonicalPath: string,
		meta?: { size?: number; mtime?: number; deleted?: boolean },
	) => {
		tracker.mark(canonicalPath, meta);
		const localPath = toLocalPath(canonicalPath);
		if (localPath !== canonicalPath) {
			tracker.mark(localPath, meta);
		}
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
		const idx = localPath.lastIndexOf("/");
		if (idx <= 0) return;
		const parts = localPath.slice(0, idx).split("/");
		let cur = "";
		for (const part of parts) {
			if (!part) continue;
			cur = cur ? `${cur}/${part}` : part;
			await ensureDirOnce(cur);
		}
	};

	const cleanupEmptyParentDirs = async (localPath: string) => {
		let idx = localPath.lastIndexOf("/");
		while (idx > 0) {
			const dir = localPath.slice(0, idx);
			if (
				!dir ||
				dir === "." ||
				dir === configDir ||
				dir === `${configDir}/snippets` ||
				dir === `${configDir}/themes`
			) {
				break;
			}
			try {
				const listed = await adapter.list(dir);
				if (listed.files.length === 0 && listed.folders.length === 0) {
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

	return {
		listFiles: async () => (await buildAllEntries()).map((e) => e.path),
		listEntries: async () => buildAllEntries(),
		stat: async (path: string) => {
			if (isBlockedVaultPath(path)) return null;
			const st = await adapter.stat(toLocalPath(normalizeVaultRelPath(path)));
			return st && st.type === "file" ? { size: st.size, mtime: st.mtime } : null;
		},
		exists: async (path: string) => {
			if (isBlockedVaultPath(path)) return false;
			return adapter.exists(toLocalPath(normalizeVaultRelPath(path)));
		},
		readBinary: async (path: string) => {
			const safePath = assertSafePath(path, "read");
			return adapter.readBinary(toLocalPath(safePath));
		},
		writeBinary: async (path: string, data: ArrayBuffer) => {
			const safePath = assertSafePath(path, "write");
			const localPath = toLocalPath(safePath);
			markWritten(safePath, { size: data.byteLength });
			try {
				await ensureParentDir(localPath);
				await adapter.writeBinary(localPath, data);
			} finally {
				const afterSt = await adapter.stat(localPath).catch(() => null);
				markWritten(safePath, {
					size: afterSt?.type === "file" ? afterSt.size : data.byteLength,
					...(afterSt?.type === "file" ? { mtime: afterSt.mtime } : {}),
				});
			}
		},
		remove: async (path: string) => {
			const safePath = assertSafePath(path, "delete");
			const localPath = toLocalPath(safePath);
			markWritten(safePath, { deleted: true });
			try {
				if (await adapter.exists(localPath)) {
					await adapter.remove(localPath);
					await cleanupEmptyParentDirs(localPath);
				}
			} finally {
				markWritten(safePath, { deleted: true });
			}
		},
	};
}
