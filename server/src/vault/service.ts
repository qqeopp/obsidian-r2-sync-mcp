import { sha256Hex } from "../auth/crypto.ts";
import type { SyncHub } from "../sync/hub.ts";
import {
	ConflictError,
	type FileRecord,
	guessContentType,
	isAgentsInstructionPath,
	isImagePath,
	isMcpProtectedPath,
	isPdfPath,
	isTextNotePath,
	MAX_ARCHIVE_BYTES,
	MAX_MULTIPART_FILE_BYTES,
	MAX_MULTIPART_PART_BYTES,
	MULTIPART_PART_SIZE_BYTES,
	normalizeVaultPath,
	NotFoundError,
	QuotaExceededError,
	type RevisionRecord,
	sanitizeContentType,
	VaultPathError,
} from "./types.ts";

const initializedDbs = new WeakSet<D1Database>();
const STREAM_THRESHOLD_BYTES = 5 * 1024 * 1024;
const STREAM_COPY_MAX_BYTES = 50 * 1024 * 1024;
const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/i;
const MAX_REVISIONS_PER_PATH = 30;
const MIN_KEEP_REVISIONS_PER_PATH = 5;
const MAX_REVISION_AGE_MS = 90 * 24 * 60 * 60 * 1000;
const REVISION_COALESCE_WINDOW_MS = 10 * 60 * 1000;
const REVISION_SIGNIFICANT_DELTA_BYTES = 4096;
const REVISION_SIGNIFICANT_DELTA_RATIO = 0.3;
const MAX_INDEX_TEXT_BYTES = 512 * 1024;
const MAX_SEARCH_SINGLE_FILE_BYTES = 10 * 1024 * 1024;
const MAX_SEARCH_QUERY_PAGE_ROWS = 20;
const MAX_SEARCH_SCAN_BYTES = 10 * 1024 * 1024;
const MAX_REVISION_PRUNE_CHUNK = 50;
const MULTIPART_STALE_MS = 24 * 60 * 60 * 1000;
const MULTIPART_GC_INTERVAL_MS = 10 * 60 * 1000;
const SEARCH_INDEX_CATCHUP_BATCH = 35;
const DEFAULT_R2_QUOTA_GB = 10;
const MIN_R2_QUOTA_GB = 0.1;
const MAX_R2_QUOTA_GB = 10000;
const BYTES_PER_GB = 1000 * 1000 * 1000;
const R2_USAGE_CACHE_TTL_MS = 60_000;
const R2_USAGE_CACHE_MAX_ENTRIES = 16;
const R2_METRICS_TIMEOUT_MS = 5_000;

export function resolveR2QuotaBytes(rawQuotaGb?: string | number): number {
	const parsed =
		typeof rawQuotaGb === "number"
			? rawQuotaGb
			: typeof rawQuotaGb === "string" && rawQuotaGb.trim() !== ""
				? Number(rawQuotaGb.trim())
				: Number.NaN;
	const gb =
		Number.isFinite(parsed) && parsed >= MIN_R2_QUOTA_GB
			? Math.min(MAX_R2_QUOTA_GB, parsed)
			: DEFAULT_R2_QUOTA_GB;
	return Math.round(gb * BYTES_PER_GB);
}

export interface R2UsageReport {
	source: "cloudflare-api" | "d1-estimate";
	usedBytes: number;
	freeQuotaBytes: number;
	quotaGb: number;
	usedPercent: number;
	objectCount: number;
	publishedBytes: number;
	uploadedBytes: number;
	filesBytes: number;
	revisionsBytes: number;
	cached: boolean;
	checkedAt: number;
	apiError?: string;
}

const r2UsageCache = new Map<string, { expiresAt: number; report: R2UsageReport }>();
const AGENTS_CACHE_TTL_MS = 60_000;
const MAX_MATCH_LINE_CHARS = 400;
const agentsMdCache = new WeakMap<D1Database, { expiresAt: number; content: string | null }>();
const lastMultipartGcAt = new WeakMap<D1Database, number>();

function cleanOptionalPrefix(prefix?: string): string {
	const trimmed = prefix ? prefix.trim().replace(/^[/\\]+|[/\\]+$/g, "") : "";
	return trimmed ? normalizeVaultPath(trimmed) : "";
}

function setR2UsageCache(cacheKey: string, expiresAt: number, report: R2UsageReport): void {
	if (!r2UsageCache.has(cacheKey) && r2UsageCache.size >= R2_USAGE_CACHE_MAX_ENTRIES) {
		const oldestKey = r2UsageCache.keys().next().value;
		if (oldestKey !== undefined) {
			r2UsageCache.delete(oldestKey);
		}
	}
	r2UsageCache.set(cacheKey, { expiresAt, report });
}

function adjustR2UsageCache(delta: {
	filesBytes?: number;
	revisionsBytes?: number;
	objectCount?: number;
}): void {
	const filesDelta = delta.filesBytes ?? 0;
	const revisionsDelta = delta.revisionsBytes ?? 0;
	const objectDelta = delta.objectCount ?? 0;
	if (filesDelta === 0 && revisionsDelta === 0 && objectDelta === 0) return;

	const now = Date.now();
	for (const [key, entry] of r2UsageCache.entries()) {
		if (entry.expiresAt <= now) {
			r2UsageCache.delete(key);
			continue;
		}
		const prev = entry.report;
		const usedBytes = Math.max(0, prev.usedBytes + filesDelta + revisionsDelta);
		const publishedBytes = Math.max(0, prev.publishedBytes + filesDelta + revisionsDelta);
		const filesBytes = Math.max(0, prev.filesBytes + filesDelta);
		const revisionsBytes = Math.max(0, prev.revisionsBytes + revisionsDelta);
		const objectCount = Math.max(0, prev.objectCount + objectDelta);
		const usedPercent =
			prev.freeQuotaBytes > 0
				? Math.round((usedBytes / prev.freeQuotaBytes) * 10_000) / 100
				: prev.usedPercent;
		entry.report = {
			...prev,
			usedBytes,
			publishedBytes,
			filesBytes,
			revisionsBytes,
			objectCount,
			usedPercent,
		};
	}
}

export interface SearchLineMatch {
	line: number;
	startLine: number;
	endLine: number;
	text: string;
}

function shouldIndexText(path: string, size: number): boolean {
	return !isMcpProtectedPath(path) && isTextNotePath(path) && size <= MAX_INDEX_TEXT_BYTES;
}

function clampMatchLine(line: string, queryLower: string, terms: string[]): string {
	if (line.length <= MAX_MATCH_LINE_CHARS) return line;
	const lower = line.toLowerCase();
	let hitIdx = lower.indexOf(queryLower);
	if (hitIdx === -1) {
		for (const term of terms) {
			const pos = lower.indexOf(term);
			if (pos !== -1 && (hitIdx === -1 || pos < hitIdx)) {
				hitIdx = pos;
			}
		}
	}
	if (hitIdx === -1) {
		return `${line.slice(0, MAX_MATCH_LINE_CHARS)}...`;
	}
	const half = Math.floor(MAX_MATCH_LINE_CHARS / 2);
	const start = Math.max(0, hitIdx - half);
	const end = Math.min(line.length, start + MAX_MATCH_LINE_CHARS);
	return `${start > 0 ? "..." : ""}${line.slice(start, end)}${end < line.length ? "..." : ""}`;
}

function extractLineMatches(
	content: string,
	queryLower: string,
	terms: string[],
	options: { contextLines: number; maxMatches: number },
): { matches: SearchLineMatch[]; totalMatches: number; truncated: boolean } {
	const lines = content.split(/\r?\n/);
	const totalLines = lines.length;
	const matchedIndices: number[] = [];

	for (let i = 0; i < totalLines; i++) {
		if (lines[i].toLowerCase().includes(queryLower)) {
			matchedIndices.push(i);
		}
	}

	if (matchedIndices.length === 0 && terms.length > 1) {
		for (let i = 0; i < totalLines; i++) {
			const lowerLine = lines[i].toLowerCase();
			if (terms.some((t) => lowerLine.includes(t))) {
				matchedIndices.push(i);
			}
		}
	}

	const totalMatches = matchedIndices.length;
	if (totalMatches === 0) {
		return { matches: [], totalMatches: 0, truncated: false };
	}

	const ctx = Math.max(0, Math.min(options.contextLines, 10));
	const cap = Math.max(1, Math.min(options.maxMatches, 50));

	const hunks: Array<{ anchorLine: number; hStart: number; hEnd: number }> = [];
	let lastIncludedIdx = -1;

	for (let m = 0; m < matchedIndices.length; m++) {
		const idx = matchedIndices[m];
		const hStart = Math.max(0, idx - ctx);
		const hEnd = Math.min(totalLines - 1, idx + ctx);
		const prev = hunks[hunks.length - 1];
		if (prev && hStart <= prev.hEnd + 1) {
			prev.hEnd = Math.max(prev.hEnd, hEnd);
			lastIncludedIdx = m;
		} else {
			if (hunks.length >= cap) {
				break;
			}
			hunks.push({ anchorLine: idx + 1, hStart, hEnd });
			lastIncludedIdx = m;
		}
	}

	const truncated = lastIncludedIdx < matchedIndices.length - 1;
	const matches: SearchLineMatch[] = hunks.map((h) => {
		const sliceLines: string[] = [];
		for (let ln = h.hStart; ln <= h.hEnd; ln++) {
			sliceLines.push(`${ln + 1}: ${clampMatchLine(lines[ln], queryLower, terms)}`);
		}
		return {
			line: h.anchorLine,
			startLine: h.hStart + 1,
			endLine: h.hEnd + 1,
			text: sliceLines.join("\n"),
		};
	});

	return { matches, totalMatches, truncated };
}

function r2VaultKey(path: string): string {
	return `vault/${path}`;
}

function r2ObjectKey(): string {
	return `objects/${crypto.randomUUID()}`;
}

function resolveFileR2Key(row: Pick<FileRecord, "path" | "r2_key">): string {
	return row.r2_key || r2VaultKey(row.path);
}

function r2PdfCacheKey(sha256: string): string {
	return `_cache/pdf-md/${sha256.toLowerCase()}.md`;
}

function r2DocCacheKey(sha256: string): string {
	return `_cache/doc-md/${sha256.toLowerCase()}.md`;
}

function r2RevisionKey(path: string, version: number): string {
	const safeSlug = path.replace(/[^A-Za-z0-9._/-]/g, "_");
	return `versions/${safeSlug}/v${version}-${Date.now()}-${crypto.randomUUID()}`;
}

export class VaultService {
	private readonly db: D1Database;
	private readonly bucket: R2Bucket;
	private readonly hub?: DurableObjectNamespace<SyncHub>;

	constructor(env: Pick<Env, "VAULT_DB" | "VAULT_BUCKET"> & { SYNC_HUB?: unknown }) {
		this.db = env.VAULT_DB;
		this.bucket = env.VAULT_BUCKET;
		this.hub =
			"SYNC_HUB" in env && env.SYNC_HUB
				? (env.SYNC_HUB as unknown as DurableObjectNamespace<SyncHub>)
				: undefined;
	}

	private async notifyHub(event: {
		seq: number;
		path: string;
		action: "put" | "delete" | "move" | "restore";
		actor: string;
	}): Promise<void> {
		if (!this.hub) return;
		try {
			await this.hub.getByName("default-vault").broadcast({
				type: "sync",
				...event,
				timestamp: Date.now(),
			});
		} catch (err) {
			console.warn("SyncHub broadcast skipped:", err);
		}
	}

	async ensureSchema(): Promise<void> {
		if (initializedDbs.has(this.db)) return;
		await this.db.batch([
			this.db.prepare(
				`CREATE TABLE IF NOT EXISTS sync_meta (
					key TEXT PRIMARY KEY,
					value INTEGER NOT NULL
				)`,
			),
			this.db.prepare(`INSERT OR IGNORE INTO sync_meta (key, value) VALUES ('last_seq', 0)`),
			this.db.prepare(
				`CREATE TABLE IF NOT EXISTS files (
					path TEXT PRIMARY KEY,
					sha256 TEXT NOT NULL,
					size INTEGER NOT NULL,
					content_type TEXT NOT NULL DEFAULT 'text/markdown; charset=utf-8',
					version INTEGER NOT NULL DEFAULT 1,
					seq INTEGER NOT NULL,
					deleted INTEGER NOT NULL DEFAULT 0,
					updated_at INTEGER NOT NULL,
					updated_by TEXT NOT NULL,
					r2_key TEXT
				)`,
			),
			this.db.prepare(`CREATE INDEX IF NOT EXISTS idx_files_seq ON files (seq)`),
			this.db.prepare(`CREATE INDEX IF NOT EXISTS idx_files_deleted ON files (deleted, path)`),
			this.db.prepare(`CREATE INDEX IF NOT EXISTS idx_files_sha256 ON files (deleted, sha256)`),
			this.db.prepare(
				`CREATE TABLE IF NOT EXISTS revisions (
					id INTEGER PRIMARY KEY AUTOINCREMENT,
					path TEXT NOT NULL,
					version INTEGER NOT NULL,
					sha256 TEXT NOT NULL,
					size INTEGER NOT NULL,
					r2_key TEXT NOT NULL,
					reason TEXT NOT NULL,
					created_at INTEGER NOT NULL,
					created_by TEXT NOT NULL
				)`,
			),
			this.db.prepare(
				`CREATE INDEX IF NOT EXISTS idx_revisions_path ON revisions (path, version DESC)`,
			),
			this.db.prepare(`CREATE INDEX IF NOT EXISTS idx_revisions_sha256 ON revisions (sha256)`),
			this.db.prepare(
				`CREATE TABLE IF NOT EXISTS note_search_index (
					path TEXT PRIMARY KEY,
					version INTEGER NOT NULL,
					updated_at INTEGER NOT NULL,
					content TEXT NOT NULL,
					path_lower TEXT,
					content_lower TEXT
				)`,
			),
			this.db.prepare(
				`CREATE INDEX IF NOT EXISTS idx_note_search_updated ON note_search_index (updated_at DESC)`,
			),
			this.db.prepare(
				`CREATE TABLE IF NOT EXISTS multipart_uploads (
					upload_id TEXT PRIMARY KEY,
					path TEXT NOT NULL,
					r2_key TEXT NOT NULL,
					expected_sha256 TEXT,
					expected_size INTEGER,
					created_at INTEGER NOT NULL
				)`,
			),
			this.db.prepare(
				`CREATE INDEX IF NOT EXISTS idx_multipart_uploads_created ON multipart_uploads (created_at)`,
			),
		]);
		const [fileCols, indexCols] = await this.db.batch([
			this.db.prepare(`PRAGMA table_info(files)`),
			this.db.prepare(`PRAGMA table_info(note_search_index)`),
		]);
		const addColumnIfMissing = async (
			existingCols: Array<{ name: string }>,
			table: string,
			colName: string,
			colDef: string,
		) => {
			if (existingCols.some((c) => c.name === colName)) return;
			try {
				await this.db.prepare(`ALTER TABLE ${table} ADD COLUMN ${colName} ${colDef}`).run();
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				if (!/duplicate column name/i.test(msg)) {
					throw err;
				}
			}
		};
		const fileColRows = (fileCols.results as Array<{ name: string }> | undefined) ?? [];
		const indexColRows = (indexCols.results as Array<{ name: string }> | undefined) ?? [];
		await addColumnIfMissing(fileColRows, "files", "r2_key", "TEXT");
		await addColumnIfMissing(indexColRows, "note_search_index", "path_lower", "TEXT");
		await addColumnIfMissing(indexColRows, "note_search_index", "content_lower", "TEXT");
		initializedDbs.add(this.db);
	}

	private async upsertSearchIndex(
		path: string,
		version: number,
		updatedAt: number,
		content: string,
	): Promise<void> {
		await this.db
			.prepare(
				`INSERT INTO note_search_index (path, version, updated_at, content, path_lower, content_lower)
				 VALUES (?, ?, ?, ?, ?, ?)
				 ON CONFLICT(path) DO UPDATE SET
				   version = excluded.version,
				   updated_at = excluded.updated_at,
				   content = excluded.content,
				   path_lower = excluded.path_lower,
				   content_lower = excluded.content_lower`,
			)
			.bind(path, version, updatedAt, content, path.toLowerCase(), content.toLowerCase())
			.run();
	}

	private async removeFromSearchIndex(path: string): Promise<void> {
		await this.db.prepare(`DELETE FROM note_search_index WHERE path = ?`).bind(path).run();
	}

	private async catchUpSearchIndex(budget = SEARCH_INDEX_CATCHUP_BATCH): Promise<number> {
		await this.db
			.prepare(
				`DELETE FROM note_search_index
				 WHERE NOT EXISTS (
				   SELECT 1 FROM files f
				   WHERE f.path = note_search_index.path AND f.deleted = 0
				 )`,
			)
			.run();

		const pendingRes = await this.db
			.prepare(
				`SELECT f.path, f.version, f.size, f.updated_at, f.r2_key
				 FROM files f
				 LEFT JOIN note_search_index i ON i.path = f.path
				 WHERE f.deleted = 0
				   AND f.size <= ?
				   AND (
				     lower(f.path) LIKE '%.md'
				     OR lower(f.path) LIKE '%.txt'
				     OR lower(f.path) LIKE '%.canvas'
				     OR lower(f.path) LIKE '%.json'
				     OR lower(f.path) LIKE '%.css'
				     OR lower(f.path) LIKE '%.yaml'
				     OR lower(f.path) LIKE '%.yml'
				   )
				   AND lower(f.path) NOT LIKE '.obsidian/%'
				   AND lower(f.path) NOT LIKE '.trash/%'
				   AND lower(f.path) NOT LIKE '\\_versions/%' ESCAPE '\\'
				   AND (i.path IS NULL OR i.version != f.version OR i.path_lower IS NULL OR i.content_lower IS NULL)
				 ORDER BY f.updated_at DESC
				 LIMIT ?`,
			)
			.bind(MAX_INDEX_TEXT_BYTES, budget)
			.all<{
				path: string;
				version: number;
				size: number;
				updated_at: number;
				r2_key: string | null;
			}>();

		const candidates = (pendingRes.results ?? []).filter((f) => shouldIndexText(f.path, f.size));
		if (candidates.length === 0) return 0;

		const BATCH = 10;
		let indexed = 0;
		for (let i = 0; i < candidates.length; i += BATCH) {
			const slice = candidates.slice(i, i + BATCH);
			const fetched = await Promise.all(
				slice.map(async (row) => {
					const obj = await this.bucket.get(resolveFileR2Key(row));
					if (!obj) {
						console.warn(
							`Search index catch-up: R2 object missing for ${row.path} v${row.version}; recording empty sentinel`,
						);
						return { row, content: "" };
					}
					const content = await obj.text();
					return { row, content };
				}),
			);
			const stmts: D1PreparedStatement[] = [];
			for (const item of fetched) {
				stmts.push(
					this.db
						.prepare(
							`INSERT INTO note_search_index (path, version, updated_at, content, path_lower, content_lower)
							 VALUES (?, ?, ?, ?, ?, ?)
							 ON CONFLICT(path) DO UPDATE SET
							   version = excluded.version,
							   updated_at = excluded.updated_at,
							   content = excluded.content,
							   path_lower = excluded.path_lower,
							   content_lower = excluded.content_lower`,
						)
						.bind(
							item.row.path,
							item.row.version,
							item.row.updated_at,
							item.content,
							item.row.path.toLowerCase(),
							item.content.toLowerCase(),
						),
				);
			}
			if (stmts.length > 0) {
				await this.db.batch(stmts);
				indexed += stmts.length;
			}
		}
		return indexed;
	}

	async getLatestSeq(): Promise<number> {
		await this.ensureSchema();
		const row = await this.db
			.prepare(`SELECT value FROM sync_meta WHERE key = 'last_seq'`)
			.first<{ value: number }>();
		return row?.value ?? 0;
	}

	async getFileMeta(rawPath: string): Promise<FileRecord | null> {
		await this.ensureSchema();
		const path = normalizeVaultPath(rawPath);
		return this.db.prepare(`SELECT * FROM files WHERE path = ?`).bind(path).first<FileRecord>();
	}

	async listChanges(
		sinceSeq: number,
		limit = 500,
	): Promise<{ latestSeq: number; hasMore: boolean; changes: FileRecord[] }> {
		await this.ensureSchema();
		const safeLimit = Math.max(1, Math.min(limit, 1000));
		const [seqRes, rows] = await this.db.batch([
			this.db.prepare(`SELECT value FROM sync_meta WHERE key = 'last_seq'`),
			this.db
				.prepare(`SELECT * FROM files WHERE seq > ? ORDER BY seq ASC LIMIT ?`)
				.bind(sinceSeq, safeLimit + 1),
		]);
		const latestSeq = (seqRes.results?.[0] as { value: number } | undefined)?.value ?? 0;
		const items = (rows.results as FileRecord[] | undefined) ?? [];
		const hasMore = items.length > safeLimit;
		return {
			latestSeq,
			hasMore,
			changes: hasMore ? items.slice(0, safeLimit) : items,
		};
	}

	async listFilesSnapshot(options?: {
		prefix?: string;
		includeDeleted?: boolean;
		limit?: number;
		cursor?: string;
	}): Promise<{
		latestSeq: number;
		files: FileRecord[];
		hasMore: boolean;
		nextCursor: string | null;
	}> {
		await this.ensureSchema();
		const safeLimit = Math.max(1, Math.min(options?.limit ?? 5000, 5000));
		const conditions: string[] = [];
		const bindings: Array<string | number> = [];

		if (!(options?.includeDeleted ?? false)) {
			conditions.push(`deleted = 0`);
		}
		if (options?.prefix) {
			const normalizedPrefix = cleanOptionalPrefix(options.prefix);
			if (normalizedPrefix) {
				const prefixLike = `${normalizedPrefix.replace(/[%_\\]/g, "\\$&")}/%`;
				conditions.push(`(path = ? OR path LIKE ? ESCAPE '\\')`);
				bindings.push(normalizedPrefix, prefixLike);
			}
		}
		if (options?.cursor) {
			conditions.push(`path > ?`);
			bindings.push(options.cursor);
		}

		const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
		const sql = `SELECT * FROM files ${whereClause} ORDER BY path ASC LIMIT ?`;
		const [seqRes, rows] = await this.db.batch([
			this.db.prepare(`SELECT value FROM sync_meta WHERE key = 'last_seq'`),
			this.db.prepare(sql).bind(...bindings, safeLimit + 1),
		]);
		const latestSeq = (seqRes.results?.[0] as { value: number } | undefined)?.value ?? 0;
		const items = (rows.results as FileRecord[] | undefined) ?? [];
		const hasMore = items.length > safeLimit;
		const files = hasMore ? items.slice(0, safeLimit) : items;
		const nextCursor = hasMore && files.length > 0 ? files[files.length - 1].path : null;
		return { latestSeq, files, hasMore, nextCursor };
	}

	async listFiles(options?: {
		prefix?: string;
		excludePrefixes?: string[];
		extension?: string;
		includeDeleted?: boolean;
		excludeProtected?: boolean;
		sortBy?: "path" | "updatedAt";
		limit?: number;
	}): Promise<FileRecord[]> {
		await this.ensureSchema();
		const safeLimit = Math.max(1, Math.min(options?.limit ?? 1000, 5000));
		const conditions: string[] = [];
		const bindings: Array<string | number> = [];

		if (!(options?.includeDeleted ?? false)) {
			conditions.push(`deleted = 0`);
		}

		if (options?.excludeProtected) {
			conditions.push(
				`lower(path) <> '.obsidian' AND lower(path) NOT LIKE '.obsidian/%'`,
				`lower(path) <> '.trash' AND lower(path) NOT LIKE '.trash/%'`,
				`lower(path) <> '_versions' AND lower(path) NOT LIKE '\\_versions/%' ESCAPE '\\'`,
			);
		}

		if (options?.prefix) {
			const cleanPrefix = options.prefix.trim().replace(/^[/\\]+|[/\\]+$/g, "");
			if (cleanPrefix) {
				const normalizedPrefix = normalizeVaultPath(cleanPrefix);
				const prefixLike = `${normalizedPrefix.replace(/[%_\\]/g, "\\$&")}/%`;
				conditions.push(`(path = ? OR path LIKE ? ESCAPE '\\')`);
				bindings.push(normalizedPrefix, prefixLike);
			}
		}

		if (options?.excludePrefixes) {
			for (const rawEx of options.excludePrefixes) {
				const cleanEx = rawEx.trim().replace(/^[/\\]+|[/\\]+$/g, "");
				if (!cleanEx) continue;
				const exLower = normalizeVaultPath(cleanEx).toLowerCase();
				const exLike = `${exLower.replace(/[%_\\]/g, "\\$&")}/%`;
				conditions.push(`NOT (lower(path) = ? OR lower(path) LIKE ? ESCAPE '\\')`);
				bindings.push(exLower, exLike);
			}
		}

		if (options?.extension) {
			const rawExt = options.extension.trim();
			if (rawExt) {
				const extLower = (rawExt.startsWith(".") ? rawExt : `.${rawExt}`).toLowerCase();
				const extLike = `%${extLower.replace(/[%_\\]/g, "\\$&")}`;
				conditions.push(`lower(path) LIKE ? ESCAPE '\\'`);
				bindings.push(extLike);
			}
		}

		const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
		const orderBy =
			options?.sortBy === "updatedAt" ? `ORDER BY updated_at DESC, path ASC` : `ORDER BY path ASC`;
		const sql = `SELECT * FROM files ${whereClause} ${orderBy} LIMIT ?`;
		const res = await this.db
			.prepare(sql)
			.bind(...bindings, safeLimit)
			.all<FileRecord>();
		return res.results ?? [];
	}

	async readFile(rawPath: string): Promise<{ meta: FileRecord; object: R2ObjectBody }> {
		await this.ensureSchema();
		const path = normalizeVaultPath(rawPath);
		const meta = await this.getFileMeta(path);
		if (!meta || meta.deleted === 1) {
			throw new NotFoundError(`File not found: ${path}`);
		}
		const object = await this.bucket.get(resolveFileR2Key(meta));
		if (!object) {
			throw new NotFoundError(`Object missing in R2 for: ${path}`);
		}
		return { meta, object };
	}

	async readFileRangeByMeta(
		meta: FileRecord,
		range: { offset: number; length: number },
	): Promise<R2ObjectBody | null> {
		return this.bucket.get(resolveFileR2Key(meta), { range });
	}

	async readFileRange(
		rawPath: string,
		range: { offset: number; length: number },
	): Promise<{ meta: FileRecord; object: R2ObjectBody }> {
		await this.ensureSchema();
		const path = normalizeVaultPath(rawPath);
		const meta = await this.getFileMeta(path);
		if (!meta || meta.deleted === 1) {
			throw new NotFoundError(`File not found: ${path}`);
		}
		const object = await this.bucket.get(resolveFileR2Key(meta), { range });
		if (!object) {
			throw new NotFoundError(`Object missing in R2 for: ${path}`);
		}
		return { meta, object };
	}

	async readNoteText(
		rawPath: string,
		options?: { maxBytes?: number },
	): Promise<{ meta: FileRecord; content: string }> {
		await this.ensureSchema();
		const path = normalizeVaultPath(rawPath);
		const meta = await this.getFileMeta(path);
		if (!meta || meta.deleted === 1) {
			throw new NotFoundError(`File not found: ${path}`);
		}
		if (options?.maxBytes !== undefined && meta.size > options.maxBytes) {
			throw new VaultPathError(
				`Note "${path}" (${(meta.size / (1024 * 1024)).toFixed(2)} MB) exceeds max text read limit (${(options.maxBytes / (1024 * 1024)).toFixed(0)} MB).`,
			);
		}
		const object = await this.bucket.get(resolveFileR2Key(meta));
		if (!object) {
			throw new NotFoundError(`Object missing in R2 for: ${path}`);
		}
		const content = await object.text();
		return { meta, content };
	}

	private assertBaseVersion(path: string, existing: FileRecord | null, baseVersion?: number): void {
		if (baseVersion === undefined) return;
		if (baseVersion === 0) {
			if (existing && existing.deleted === 0) {
				throw new ConflictError(`File already exists at version ${existing.version}`, existing);
			}
			return;
		}
		if (!existing || existing.deleted === 1 || existing.version !== baseVersion) {
			throw new ConflictError(
				`Version mismatch for ${path}: expected ${baseVersion}, actual ${existing?.deleted === 0 ? existing.version : 0}`,
				existing,
			);
		}
	}

	private async recordFileWrite(input: {
		path: string;
		sha256: string;
		size: number;
		contentType: string;
		existing: FileRecord | null;
		updatedBy: string;
		r2Key: string;
	}): Promise<FileRecord> {
		const nextVersion = input.existing ? input.existing.version + 1 : 1;
		const now = Date.now();

		const writeStmt =
			input.existing === null
				? this.db
						.prepare(
							`INSERT INTO files (path, sha256, size, content_type, version, seq, deleted, updated_at, updated_by, r2_key)
							 VALUES (?, ?, ?, ?, 1, (SELECT value + 1 FROM sync_meta WHERE key = 'last_seq'), 0, ?, ?, ?)
							 ON CONFLICT(path) DO NOTHING`,
						)
						.bind(
							input.path,
							input.sha256,
							input.size,
							input.contentType,
							now,
							input.updatedBy,
							input.r2Key,
						)
				: this.db
						.prepare(
							`UPDATE files
							 SET sha256 = ?,
							     size = ?,
							     content_type = ?,
							     version = ?,
							     seq = (SELECT value + 1 FROM sync_meta WHERE key = 'last_seq'),
							     deleted = 0,
							     updated_at = ?,
							     updated_by = ?,
							     r2_key = ?
							 WHERE path = ? AND version = ? AND deleted = ?`,
						)
						.bind(
							input.sha256,
							input.size,
							input.contentType,
							nextVersion,
							now,
							input.updatedBy,
							input.r2Key,
							input.path,
							input.existing.version,
							input.existing.deleted,
						);

		const [writeRes, , fetchRes] = await this.db.batch([
			writeStmt,
			this.db.prepare(
				`UPDATE sync_meta SET value = value + 1 WHERE key = 'last_seq' AND changes() = 1`,
			),
			this.db.prepare(`SELECT * FROM files WHERE path = ?`).bind(input.path),
		]);

		const latest = (fetchRes.results?.[0] as FileRecord | undefined) ?? null;
		if ((writeRes.meta.changes ?? 0) !== 1 || !latest) {
			throw new ConflictError(`Concurrent modification detected for ${input.path}`, latest);
		}

		const oldActiveBytes = input.existing && input.existing.deleted === 0 ? input.existing.size : 0;
		const objectDelta = input.existing && input.existing.deleted === 0 ? 0 : 1;
		adjustR2UsageCache({
			filesBytes: input.size - oldActiveBytes,
			objectCount: objectDelta,
		});
		return latest;
	}

	private async cleanupOrphanDerivedCaches(path: string, sha256: string): Promise<void> {
		if (!sha256 || isTextNotePath(path)) return;
		const normalizedSha = sha256.toLowerCase();
		const [activeRef, revRef] = await Promise.all([
			this.db
				.prepare(`SELECT 1 FROM files WHERE deleted = 0 AND sha256 = ? LIMIT 1`)
				.bind(normalizedSha)
				.first(),
			this.db
				.prepare(`SELECT 1 FROM revisions WHERE sha256 = ? LIMIT 1`)
				.bind(normalizedSha)
				.first(),
		]);
		if (activeRef || revRef) return;
		await Promise.all([
			this.bucket.delete(r2PdfCacheKey(normalizedSha)).catch(() => {}),
			this.bucket.delete(r2DocCacheKey(normalizedSha)).catch(() => {}),
		]);
	}

	private async pruneOldRevisions(path: string): Promise<void> {
		const res = await this.db
			.prepare(
				`SELECT id, r2_key, sha256, size, created_at FROM revisions WHERE path = ? ORDER BY version DESC, id DESC`,
			)
			.bind(path)
			.all<{ id: number; r2_key: string; sha256: string; size: number; created_at: number }>();
		const rows = res.results ?? [];
		if (rows.length <= MIN_KEEP_REVISIONS_PER_PATH) return;

		const cutoff = Date.now() - MAX_REVISION_AGE_MS;
		const stale = rows.filter(
			(row, idx) =>
				idx >= MAX_REVISIONS_PER_PATH ||
				(idx >= MIN_KEEP_REVISIONS_PER_PATH && row.created_at < cutoff),
		);
		if (stale.length === 0) return;

		const prunedShas = new Set<string>();
		let prunedBytes = 0;
		let prunedCount = 0;

		// Delete D1 rows in <=50-row chunks BEFORE R2 objects so D1's 100-variable limit
		// is never exceeded and a transient D1 failure never leaves metadata pointing at deleted blobs.
		for (let i = 0; i < stale.length; i += MAX_REVISION_PRUNE_CHUNK) {
			const chunk = stale.slice(i, i + MAX_REVISION_PRUNE_CHUNK);
			const placeholders = chunk.map(() => "?").join(", ");
			await this.db
				.prepare(`DELETE FROM revisions WHERE id IN (${placeholders})`)
				.bind(...chunk.map((r) => r.id))
				.run();
			await this.bucket.delete(chunk.map((r) => r.r2_key)).catch((err) => {
				console.warn("Pruned revision R2 blob cleanup skipped:", err);
			});
			for (const r of chunk) {
				prunedBytes += r.size;
				prunedCount++;
				prunedShas.add(r.sha256.toLowerCase());
			}
		}

		if (prunedCount > 0) {
			adjustR2UsageCache({ revisionsBytes: -prunedBytes, objectCount: -prunedCount });
		}
		if (!isTextNotePath(path) && prunedShas.size > 0) {
			await Promise.all([...prunedShas].map((sha) => this.cleanupOrphanDerivedCaches(path, sha)));
		}
	}

	private async archivePreviousObject(
		existing: FileRecord,
		reason: "overwrite" | "delete" | "conflict",
		actor: string,
		options?: { nextSize?: number; deferPrune?: boolean },
	): Promise<boolean> {
		const oldKey = resolveFileR2Key(existing);
		if (existing.size > MAX_ARCHIVE_BYTES) {
			await this.bucket.delete(oldKey).catch(() => {});
			await this.cleanupOrphanDerivedCaches(existing.path, existing.sha256).catch(() => {});
			return false;
		}

		// Coalesce rapid same-actor micro-edits within 10 minutes to save R2 space and revision slots,
		// while always preserving deletes, conflicts, cross-device/MCP overwrites, and major edits.
		if (reason === "overwrite" && existing.updated_by === actor) {
			const nextSize = options?.nextSize;
			const significantDelta =
				nextSize !== undefined &&
				Math.abs(nextSize - existing.size) >=
					Math.max(
						REVISION_SIGNIFICANT_DELTA_BYTES,
						Math.round(existing.size * REVISION_SIGNIFICANT_DELTA_RATIO),
					);
			if (!significantDelta) {
				const latestRev = await this.db
					.prepare(
						`SELECT id, version, created_at, created_by FROM revisions WHERE path = ? ORDER BY version DESC, id DESC LIMIT 1`,
					)
					.bind(existing.path)
					.first<{ id: number; version: number; created_at: number; created_by: string }>();
				if (
					latestRev &&
					latestRev.created_by === actor &&
					Date.now() - latestRev.created_at < REVISION_COALESCE_WINDOW_MS
				) {
					await this.bucket.delete(oldKey).catch(() => {});
					await this.cleanupOrphanDerivedCaches(existing.path, existing.sha256).catch(() => {});
					return false;
				}
			}
		}

		let archiveKey = oldKey;
		if (!oldKey.startsWith("objects/")) {
			const prevObj = await this.bucket.get(oldKey);
			if (!prevObj) return false;

			archiveKey = r2RevisionKey(existing.path, existing.version);
			if (prevObj.size > STREAM_THRESHOLD_BYTES) {
				const { readable, writable } = new FixedLengthStream(prevObj.size);
				const pipePromise = prevObj.body.pipeTo(writable);
				await Promise.all([
					this.bucket.put(archiveKey, readable, { httpMetadata: prevObj.httpMetadata }),
					pipePromise,
				]);
			} else {
				const bytes = await prevObj.arrayBuffer();
				await this.bucket.put(archiveKey, bytes, { httpMetadata: prevObj.httpMetadata });
			}
			await this.bucket.delete(oldKey).catch(() => {});
		} else {
			const head = await this.bucket.head(oldKey);
			if (!head) return false;
		}

		await this.db
			.prepare(
				`INSERT INTO revisions (path, version, sha256, size, r2_key, reason, created_at, created_by)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.bind(
				existing.path,
				existing.version,
				existing.sha256,
				existing.size,
				archiveKey,
				reason,
				Date.now(),
				actor,
			)
			.run();

		adjustR2UsageCache({ revisionsBytes: existing.size, objectCount: 1 });

		if (!options?.deferPrune) {
			await this.pruneOldRevisions(existing.path).catch((err) => {
				console.warn("Revision prune skipped:", err);
			});
		}
		return true;
	}

	async putFile(input: {
		path: string;
		data: ArrayBuffer | Uint8Array | string;
		contentType?: string;
		baseVersion?: number;
		updatedBy: string;
		skipNotify?: boolean;
	}): Promise<{ meta: FileRecord; unchanged: boolean }> {
		await this.ensureSchema();
		const path = normalizeVaultPath(input.path);
		const bytes =
			typeof input.data === "string"
				? new TextEncoder().encode(input.data)
				: input.data instanceof Uint8Array
					? input.data
					: new Uint8Array(input.data);
		const size = bytes.byteLength;
		const sha256 = await sha256Hex(bytes);
		const contentType = sanitizeContentType(input.contentType, path);
		const existing = await this.getFileMeta(path);

		this.assertBaseVersion(path, existing, input.baseVersion);

		if (existing && existing.deleted === 0 && existing.sha256 === sha256) {
			return { meta: existing, unchanged: true };
		}

		const stagedKey = r2ObjectKey();
		await this.bucket.put(stagedKey, bytes, {
			httpMetadata: { contentType },
		});

		let record: FileRecord;
		try {
			record = await this.recordFileWrite({
				path,
				sha256,
				size,
				contentType,
				existing,
				updatedBy: input.updatedBy,
				r2Key: stagedKey,
			});
		} catch (err) {
			await this.bucket.delete(stagedKey).catch(() => {});
			throw err;
		}

		const archived =
			existing && existing.deleted === 0
				? await this.archivePreviousObject(existing, "overwrite", input.updatedBy, {
						nextSize: size,
						deferPrune: true,
					}).catch((err) => {
						console.warn("Previous revision archive skipped after write:", err);
						return false;
					})
				: false;

		if (isAgentsInstructionPath(record.path)) {
			agentsMdCache.delete(this.db);
		}

		const sideEffects: Promise<unknown>[] = [
			shouldIndexText(path, size)
				? this.upsertSearchIndex(
						record.path,
						record.version,
						record.updated_at,
						typeof input.data === "string" ? input.data : new TextDecoder().decode(bytes),
					).catch((err) => console.warn("Search index upsert skipped:", err))
				: this.removeFromSearchIndex(path).catch(() => {}),
		];
		if (archived && existing) {
			sideEffects.push(
				this.pruneOldRevisions(existing.path).catch((err) =>
					console.warn("Revision prune skipped:", err),
				),
			);
		}
		if (!input.skipNotify) {
			sideEffects.push(
				this.notifyHub({
					seq: record.seq,
					path: record.path,
					action: "put",
					actor: input.updatedBy,
				}),
			);
		}
		await Promise.all(sideEffects);

		return { meta: record, unchanged: false };
	}

	async cleanupStaleMultipartUploads(
		maxAgeMs = MULTIPART_STALE_MS,
		batchLimit = 20,
	): Promise<number> {
		await this.ensureSchema();
		const cutoff = Date.now() - Math.max(0, maxAgeMs);
		const safeLimit = Math.max(1, Math.min(batchLimit, 50));
		const res = await this.db
			.prepare(
				`SELECT upload_id, r2_key FROM multipart_uploads WHERE created_at < ? ORDER BY created_at ASC LIMIT ?`,
			)
			.bind(cutoff, safeLimit)
			.all<{ upload_id: string; r2_key: string }>();
		const rows = res.results ?? [];
		if (rows.length === 0) return 0;

		await Promise.all(
			rows.map((row) =>
				this.bucket
					.resumeMultipartUpload(row.r2_key, row.upload_id)
					.abort()
					.catch(() => {}),
			),
		);
		const placeholders = rows.map(() => "?").join(", ");
		await this.db
			.prepare(`DELETE FROM multipart_uploads WHERE upload_id IN (${placeholders})`)
			.bind(...rows.map((r) => r.upload_id))
			.run();
		return rows.length;
	}

	async startMultipartUpload(input: {
		path: string;
		contentType?: string;
		baseVersion?: number;
		sha256?: string;
		size?: number;
	}): Promise<
		{ unchanged: true; meta: FileRecord } | { unchanged: false; uploadId: string; partSize: number }
	> {
		await this.ensureSchema();
		const now = Date.now();
		const prevGc = lastMultipartGcAt.get(this.db) ?? 0;
		if (now - prevGc >= MULTIPART_GC_INTERVAL_MS) {
			lastMultipartGcAt.set(this.db, now);
			await this.cleanupStaleMultipartUploads().catch((err) => {
				console.warn("Stale multipart upload cleanup skipped:", err);
			});
		}
		const path = normalizeVaultPath(input.path);

		if (input.size !== undefined) {
			if (!Number.isFinite(input.size) || input.size < 0 || input.size > MAX_MULTIPART_FILE_BYTES) {
				throw new VaultPathError(
					`File size must be between 0 and ${MAX_MULTIPART_FILE_BYTES} bytes`,
				);
			}
		}

		let normalizedSha: string | undefined;
		if (input.sha256 !== undefined) {
			if (!SHA256_HEX_REGEX.test(input.sha256)) {
				throw new VaultPathError("Invalid sha256 digest");
			}
			normalizedSha = input.sha256.toLowerCase();
		}

		const existing = await this.getFileMeta(path);
		this.assertBaseVersion(path, existing, input.baseVersion);

		if (normalizedSha && existing && existing.deleted === 0 && existing.sha256 === normalizedSha) {
			return { unchanged: true, meta: existing };
		}

		const contentType = sanitizeContentType(input.contentType, path);
		const stagedKey = r2ObjectKey();
		const upload = await this.bucket.createMultipartUpload(stagedKey, {
			httpMetadata: { contentType },
		});
		try {
			await this.db
				.prepare(
					`INSERT INTO multipart_uploads (upload_id, path, r2_key, expected_sha256, expected_size, created_at)
					 VALUES (?, ?, ?, ?, ?, ?)`,
				)
				.bind(
					upload.uploadId,
					path,
					stagedKey,
					normalizedSha ?? null,
					input.size ?? null,
					Date.now(),
				)
				.run();
		} catch (err) {
			await upload.abort().catch(() => {});
			throw err;
		}
		return {
			unchanged: false,
			uploadId: upload.uploadId,
			partSize: MULTIPART_PART_SIZE_BYTES,
		};
	}

	async uploadMultipartPart(input: {
		path: string;
		uploadId: string;
		partNumber: number;
		data: ArrayBuffer;
	}): Promise<R2UploadedPart> {
		await this.ensureSchema();
		const path = normalizeVaultPath(input.path);
		if (!input.uploadId) {
			throw new VaultPathError("Missing uploadId");
		}
		if (!Number.isInteger(input.partNumber) || input.partNumber < 1 || input.partNumber > 10000) {
			throw new VaultPathError("partNumber must be an integer between 1 and 10000");
		}
		if (input.data.byteLength > MAX_MULTIPART_PART_BYTES) {
			throw new VaultPathError(`Part exceeds max size (${MAX_MULTIPART_PART_BYTES} bytes)`);
		}
		const pending = await this.db
			.prepare(`SELECT r2_key FROM multipart_uploads WHERE upload_id = ? AND path = ?`)
			.bind(input.uploadId, path)
			.first<{ r2_key: string }>();
		if (!pending) {
			throw new NotFoundError(`Multipart upload not found for ${path}`);
		}
		const upload = this.bucket.resumeMultipartUpload(pending.r2_key, input.uploadId);
		return upload.uploadPart(input.partNumber, input.data);
	}

	async completeMultipartUpload(input: {
		path: string;
		uploadId: string;
		parts: R2UploadedPart[];
		sha256: string;
		contentType?: string;
		baseVersion?: number;
		updatedBy: string;
	}): Promise<{ meta: FileRecord; unchanged: boolean }> {
		await this.ensureSchema();
		const path = normalizeVaultPath(input.path);
		if (!input.uploadId) {
			throw new VaultPathError("Missing uploadId");
		}
		if (!SHA256_HEX_REGEX.test(input.sha256)) {
			throw new VaultPathError("Invalid sha256 digest");
		}
		if (!Array.isArray(input.parts) || input.parts.length === 0) {
			throw new VaultPathError("At least one uploaded part is required");
		}
		const sha256 = input.sha256.toLowerCase();
		const contentType = sanitizeContentType(input.contentType, path);
		const pending = await this.db
			.prepare(
				`SELECT r2_key, expected_sha256, expected_size FROM multipart_uploads WHERE upload_id = ? AND path = ?`,
			)
			.bind(input.uploadId, path)
			.first<{ r2_key: string; expected_sha256: string | null; expected_size: number | null }>();
		if (!pending) {
			throw new NotFoundError(`Multipart upload not found for ${path}`);
		}
		const upload = this.bucket.resumeMultipartUpload(pending.r2_key, input.uploadId);
		const cleanupUploadRow = () =>
			this.db
				.prepare(`DELETE FROM multipart_uploads WHERE upload_id = ?`)
				.bind(input.uploadId)
				.run()
				.catch(() => {});

		const existing = await this.getFileMeta(path);
		try {
			this.assertBaseVersion(path, existing, input.baseVersion);
		} catch (err) {
			if (err instanceof ConflictError) {
				await upload.abort().catch(() => {});
				await cleanupUploadRow();
			}
			throw err;
		}

		const sortedParts = [...input.parts].sort((a, b) => a.partNumber - b.partNumber);
		const completed = await upload.complete(sortedParts);
		let committed = false;

		let record: FileRecord;
		try {
			if (pending.expected_size !== null && completed.size !== pending.expected_size) {
				throw new VaultPathError(
					`Uploaded multipart size mismatch for ${path}: expected ${pending.expected_size}, got ${completed.size}`,
				);
			}
			if (completed.size > MAX_MULTIPART_FILE_BYTES) {
				throw new VaultPathError(`File size exceeds max limit (${MAX_MULTIPART_FILE_BYTES} bytes)`);
			}

			const stagedObj = await this.bucket.get(pending.r2_key);
			if (!stagedObj) {
				throw new NotFoundError(`Staged multipart object missing for ${path}`);
			}
			const digestStream = new crypto.DigestStream("SHA-256");
			await stagedObj.body.pipeTo(digestStream);
			const digestBuf = await digestStream.digest;
			const actualSha256 = Array.from(new Uint8Array(digestBuf))
				.map((b) => b.toString(16).padStart(2, "0"))
				.join("");
			if (
				actualSha256 !== sha256 ||
				(pending.expected_sha256 && actualSha256 !== pending.expected_sha256)
			) {
				throw new VaultPathError(`Uploaded multipart SHA-256 mismatch for ${path}`);
			}

			record = await this.recordFileWrite({
				path,
				sha256,
				size: completed.size,
				contentType,
				existing,
				updatedBy: input.updatedBy,
				r2Key: pending.r2_key,
			});
			committed = true;
		} catch (err) {
			if (!committed) {
				await this.bucket.delete(pending.r2_key).catch(() => {});
			}
			await cleanupUploadRow();
			throw err;
		}

		await cleanupUploadRow();

		const archived =
			existing && existing.deleted === 0
				? await this.archivePreviousObject(existing, "overwrite", input.updatedBy, {
						nextSize: completed.size,
						deferPrune: true,
					}).catch((err) => {
						console.warn("Previous revision archive skipped after multipart commit:", err);
						return false;
					})
				: false;

		if (isAgentsInstructionPath(record.path)) {
			agentsMdCache.delete(this.db);
		}

		const sideEffects: Promise<unknown>[] = [
			this.notifyHub({
				seq: record.seq,
				path: record.path,
				action: "put",
				actor: input.updatedBy,
			}),
		];
		if (!shouldIndexText(path, completed.size)) {
			sideEffects.push(this.removeFromSearchIndex(path).catch(() => {}));
		}
		if (archived && existing) {
			sideEffects.push(
				this.pruneOldRevisions(existing.path).catch((err) =>
					console.warn("Revision prune skipped:", err),
				),
			);
		}
		await Promise.all(sideEffects);

		return { meta: record, unchanged: false };
	}

	async abortMultipartUpload(input: { path: string; uploadId: string }): Promise<void> {
		await this.ensureSchema();
		const path = normalizeVaultPath(input.path);
		if (!input.uploadId) {
			throw new VaultPathError("Missing uploadId");
		}
		const pending = await this.db
			.prepare(`SELECT r2_key FROM multipart_uploads WHERE upload_id = ? AND path = ?`)
			.bind(input.uploadId, path)
			.first<{ r2_key: string }>();
		if (pending) {
			await this.bucket
				.resumeMultipartUpload(pending.r2_key, input.uploadId)
				.abort()
				.catch(() => {});
			await this.db
				.prepare(`DELETE FROM multipart_uploads WHERE upload_id = ?`)
				.bind(input.uploadId)
				.run()
				.catch(() => {});
			return;
		}
		await this.bucket
			.resumeMultipartUpload(r2VaultKey(path), input.uploadId)
			.abort()
			.catch(() => {});
	}

	async getCachedPdfMarkdown(sha256: string): Promise<string | null> {
		const obj = await this.bucket.get(r2PdfCacheKey(sha256));
		if (!obj) return null;
		return obj.text();
	}

	async putCachedPdfMarkdown(sha256: string, markdown: string): Promise<void> {
		await this.bucket.put(r2PdfCacheKey(sha256), markdown, {
			httpMetadata: { contentType: "text/markdown; charset=utf-8" },
		});
	}

	async getCachedDocMarkdown(sha256: string): Promise<string | null> {
		const obj = await this.bucket.get(r2DocCacheKey(sha256));
		if (!obj) return null;
		return obj.text();
	}

	async putCachedDocMarkdown(sha256: string, markdown: string): Promise<void> {
		await this.bucket.put(r2DocCacheKey(sha256), markdown, {
			httpMetadata: { contentType: "text/markdown; charset=utf-8" },
		});
	}

	async deleteFile(input: {
		path: string;
		baseVersion?: number;
		updatedBy: string;
		skipNotify?: boolean;
	}): Promise<{ meta: FileRecord | null; alreadyDeleted: boolean }> {
		await this.ensureSchema();
		const path = normalizeVaultPath(input.path);
		const existing = await this.getFileMeta(path);
		if (!existing || existing.deleted === 1) {
			return { meta: existing, alreadyDeleted: true };
		}
		if (input.baseVersion !== undefined && existing.version !== input.baseVersion) {
			throw new ConflictError(
				`Version mismatch deleting ${path}: expected ${input.baseVersion}, actual ${existing.version}`,
				existing,
			);
		}

		const nextVersion = existing.version + 1;
		const now = Date.now();

		const [delRes, , fetchRes] = await this.db.batch([
			this.db
				.prepare(
					`UPDATE files
					 SET version = ?,
					     seq = (SELECT value + 1 FROM sync_meta WHERE key = 'last_seq'),
					     deleted = 1,
					     updated_at = ?,
					     updated_by = ?,
					     r2_key = NULL
					 WHERE path = ? AND version = ? AND deleted = 0`,
				)
				.bind(nextVersion, now, input.updatedBy, path, existing.version),
			this.db.prepare(
				`UPDATE sync_meta SET value = value + 1 WHERE key = 'last_seq' AND changes() = 1`,
			),
			this.db.prepare(`SELECT * FROM files WHERE path = ?`).bind(path),
		]);

		const latest = (fetchRes.results?.[0] as FileRecord | undefined) ?? null;
		if ((delRes.meta.changes ?? 0) !== 1) {
			if (!latest || latest.deleted === 1) {
				return { meta: latest, alreadyDeleted: true };
			}
			throw new ConflictError(`Concurrent modification deleting ${path}`, latest);
		}

		adjustR2UsageCache({ filesBytes: -existing.size, objectCount: -1 });
		const archived = await this.archivePreviousObject(existing, "delete", input.updatedBy, {
			deferPrune: true,
		}).catch((err) => {
			console.warn("Previous revision archive skipped after delete:", err);
			return false;
		});

		const updated = latest;
		if (isAgentsInstructionPath(path)) {
			agentsMdCache.delete(this.db);
		}
		const pruneAndCacheCleanup = (
			archived
				? this.pruneOldRevisions(existing.path).catch((err) =>
						console.warn("Revision prune skipped:", err),
					)
				: Promise.resolve()
		).then(() =>
			this.cleanupOrphanDerivedCaches(existing.path, existing.sha256).catch((err) =>
				console.warn("Derived cache cleanup skipped:", err),
			),
		);
		const sideEffects: Promise<unknown>[] = [
			this.removeFromSearchIndex(path).catch(() => {}),
			pruneAndCacheCleanup,
		];
		if (updated && !input.skipNotify) {
			sideEffects.push(
				this.notifyHub({
					seq: updated.seq,
					path: updated.path,
					action: "delete",
					actor: input.updatedBy,
				}),
			);
		}
		await Promise.all(sideEffects);
		return { meta: updated, alreadyDeleted: false };
	}

	private async copyR2ObjectByKey(
		srcKey: string,
		destKey: string,
		labelPath: string,
		expectedSize: number,
		contentType: string,
	): Promise<void> {
		if (expectedSize <= STREAM_THRESHOLD_BYTES) {
			const srcObj = await this.bucket.get(srcKey);
			if (!srcObj) throw new NotFoundError(`Object missing in R2 for: ${labelPath}`);
			const bytes = await srcObj.arrayBuffer();
			await this.bucket.put(destKey, bytes, { httpMetadata: { contentType } });
			return;
		}

		if (expectedSize <= STREAM_COPY_MAX_BYTES) {
			const srcObj = await this.bucket.get(srcKey);
			if (!srcObj) throw new NotFoundError(`Object missing in R2 for: ${labelPath}`);
			const { readable, writable } = new FixedLengthStream(srcObj.size);
			await Promise.all([
				this.bucket.put(destKey, readable, { httpMetadata: { contentType } }),
				srcObj.body.pipeTo(writable),
			]);
			return;
		}

		// Files > 50 MB use R2 multipart copy in 10 MiB slices to avoid single-PUT limits and Worker OOM.
		const upload = await this.bucket.createMultipartUpload(destKey, {
			httpMetadata: { contentType },
		});
		const parts: R2UploadedPart[] = [];
		try {
			let offset = 0;
			let partNumber = 1;
			while (offset < expectedSize) {
				const length = Math.min(MULTIPART_PART_SIZE_BYTES, expectedSize - offset);
				const sliceObj = await this.bucket.get(srcKey, { range: { offset, length } });
				if (!sliceObj) {
					throw new NotFoundError(`Object slice missing in R2 for: ${labelPath} at ${offset}`);
				}
				const chunkBuf = await sliceObj.arrayBuffer();
				parts.push(await upload.uploadPart(partNumber, chunkBuf));
				offset += length;
				partNumber++;
			}
			await upload.complete(parts);
		} catch (err) {
			await upload.abort().catch(() => {});
			throw err;
		}
	}

	async moveFile(input: {
		fromPath: string;
		toPath: string;
		expectedFromVersion?: number;
		overwriteTarget?: boolean;
		updatedBy: string;
	}): Promise<{ from: FileRecord | null; to: FileRecord }> {
		await this.ensureSchema();
		const fromPath = normalizeVaultPath(input.fromPath);
		const toPath = normalizeVaultPath(input.toPath);
		if (fromPath === toPath) {
			const meta = await this.getFileMeta(fromPath);
			if (!meta || meta.deleted === 1) throw new NotFoundError(`File not found: ${fromPath}`);
			return { from: meta, to: meta };
		}

		const srcMeta = await this.getFileMeta(fromPath);
		if (!srcMeta || srcMeta.deleted === 1) {
			throw new NotFoundError(`File not found: ${fromPath}`);
		}
		if (input.expectedFromVersion !== undefined && srcMeta.version !== input.expectedFromVersion) {
			throw new ConflictError(
				`Version mismatch moving ${fromPath}: expected ${input.expectedFromVersion}, actual ${srcMeta.version}`,
				srcMeta,
			);
		}

		const destExisting = await this.getFileMeta(toPath);
		this.assertBaseVersion(toPath, destExisting, input.overwriteTarget ? undefined : 0);

		const srcIndexed = shouldIndexText(toPath, srcMeta.size)
			? await this.db
					.prepare(`SELECT content FROM note_search_index WHERE path = ? AND version = ?`)
					.bind(fromPath, srcMeta.version)
					.first<{ content: string }>()
					.catch(() => null)
			: null;

		const contentType = sanitizeContentType(srcMeta.content_type, toPath);
		const stagedToKey = r2ObjectKey();
		await this.copyR2ObjectByKey(
			resolveFileR2Key(srcMeta),
			stagedToKey,
			fromPath,
			srcMeta.size,
			contentType,
		);

		const now = Date.now();
		const newDestVersion = destExisting ? destExisting.version + 1 : 1;
		const newFromVersion = srcMeta.version + 1;

		const toWriteStmt =
			destExisting === null
				? this.db
						.prepare(
							`INSERT INTO files (path, sha256, size, content_type, version, seq, deleted, updated_at, updated_by, r2_key)
							 SELECT ?, ?, ?, ?, 1, (SELECT value + 2 FROM sync_meta WHERE key = 'last_seq'), 0, ?, ?, ?
							 WHERE EXISTS (SELECT 1 FROM files WHERE path = ? AND version = ? AND deleted = 0)
							   AND NOT EXISTS (SELECT 1 FROM files WHERE path = ?)`,
						)
						.bind(
							toPath,
							srcMeta.sha256,
							srcMeta.size,
							contentType,
							now,
							input.updatedBy,
							stagedToKey,
							fromPath,
							srcMeta.version,
							toPath,
						)
				: this.db
						.prepare(
							`UPDATE files
							 SET sha256 = ?,
							     size = ?,
							     content_type = ?,
							     version = ?,
							     seq = (SELECT value + 2 FROM sync_meta WHERE key = 'last_seq'),
							     deleted = 0,
							     updated_at = ?,
							     updated_by = ?,
							     r2_key = ?
							 WHERE path = ? AND version = ? AND deleted = ?
							   AND EXISTS (SELECT 1 FROM files WHERE path = ? AND version = ? AND deleted = 0)`,
						)
						.bind(
							srcMeta.sha256,
							srcMeta.size,
							contentType,
							newDestVersion,
							now,
							input.updatedBy,
							stagedToKey,
							toPath,
							destExisting.version,
							destExisting.deleted,
							fromPath,
							srcMeta.version,
						);

		const fromDelStmt = this.db
			.prepare(
				`UPDATE files
				 SET version = ?,
				     seq = (SELECT value + 1 FROM sync_meta WHERE key = 'last_seq'),
				     deleted = 1,
				     updated_at = ?,
				     updated_by = ?,
				     r2_key = NULL
				 WHERE path = ? AND version = ? AND deleted = 0
				   AND EXISTS (
				     SELECT 1 FROM files
				     WHERE path = ? AND version = ? AND deleted = 0 AND r2_key = ?
				   )`,
			)
			.bind(
				newFromVersion,
				now,
				input.updatedBy,
				fromPath,
				srcMeta.version,
				toPath,
				newDestVersion,
				stagedToKey,
			);

		let toRecord: FileRecord | null = null;
		let fromRecord: FileRecord | null = null;
		try {
			const [toRes, fromRes, , fetchFromRes, fetchToRes] = await this.db.batch([
				toWriteStmt,
				fromDelStmt,
				this.db.prepare(
					`UPDATE sync_meta SET value = value + 2 WHERE key = 'last_seq' AND changes() = 1`,
				),
				this.db.prepare(`SELECT * FROM files WHERE path = ?`).bind(fromPath),
				this.db.prepare(`SELECT * FROM files WHERE path = ?`).bind(toPath),
			]);
			fromRecord = (fetchFromRes.results?.[0] as FileRecord | undefined) ?? null;
			toRecord = (fetchToRes.results?.[0] as FileRecord | undefined) ?? null;

			if ((toRes.meta.changes ?? 0) !== 1 || (fromRes.meta.changes ?? 0) !== 1 || !toRecord) {
				const latestSrc = fromRecord;
				const conflictTarget =
					!latestSrc || latestSrc.deleted === 1 || latestSrc.version !== srcMeta.version
						? latestSrc
						: toRecord;
				throw new ConflictError(
					`Concurrent modification moving ${fromPath} to ${toPath}`,
					conflictTarget,
				);
			}
		} catch (err) {
			await this.bucket.delete(stagedToKey).catch(() => {});
			throw err;
		}

		const overwrittenDestBytes = destExisting && destExisting.deleted === 0 ? destExisting.size : 0;
		adjustR2UsageCache({
			filesBytes: -overwrittenDestBytes,
			objectCount: overwrittenDestBytes > 0 ? -1 : 0,
		});

		if (destExisting && destExisting.deleted === 0) {
			await this.archivePreviousObject(destExisting, "overwrite", input.updatedBy).catch((err) => {
				console.warn("Destination revision archive skipped after move:", err);
				return false;
			});
		}
		await this.archivePreviousObject(srcMeta, "delete", input.updatedBy).catch((err) => {
			console.warn("Source revision archive skipped after move:", err);
			return false;
		});
		await this.removeFromSearchIndex(fromPath).catch(() => {});

		if (srcIndexed && shouldIndexText(toPath, toRecord.size)) {
			await this.upsertSearchIndex(
				toRecord.path,
				toRecord.version,
				toRecord.updated_at,
				srcIndexed.content,
			).catch(() => {});
		} else {
			await this.removeFromSearchIndex(toRecord.path).catch(() => {});
		}
		if (isAgentsInstructionPath(fromPath) || isAgentsInstructionPath(toRecord.path)) {
			agentsMdCache.delete(this.db);
		}

		await this.notifyHub({
			seq: toRecord.seq,
			path: toRecord.path,
			action: "move",
			actor: input.updatedBy,
		});

		return { from: fromRecord, to: toRecord };
	}

	async listRevisions(rawPath: string, limit = 20): Promise<RevisionRecord[]> {
		await this.ensureSchema();
		const path = normalizeVaultPath(rawPath);
		const safeLimit = Math.max(1, Math.min(limit, 100));
		const res = await this.db
			.prepare(`SELECT * FROM revisions WHERE path = ? ORDER BY version DESC, id DESC LIMIT ?`)
			.bind(path, safeLimit)
			.all<RevisionRecord>();
		return res.results ?? [];
	}

	async readRevision(
		rawPath: string,
		version: number,
	): Promise<{ revision: RevisionRecord; object: R2ObjectBody }> {
		await this.ensureSchema();
		const path = normalizeVaultPath(rawPath);
		const rev = await this.db
			.prepare(`SELECT * FROM revisions WHERE path = ? AND version = ? ORDER BY id DESC LIMIT 1`)
			.bind(path, version)
			.first<RevisionRecord>();
		if (!rev) {
			throw new NotFoundError(`Revision v${version} not found for ${path}`);
		}
		const obj = await this.bucket.get(rev.r2_key);
		if (!obj) {
			throw new NotFoundError(`Archived object missing in R2 for ${path} v${version}`);
		}
		return { revision: rev, object: obj };
	}

	async readRevisionText(
		rawPath: string,
		version: number,
		options?: { maxBytes?: number },
	): Promise<{ revision: RevisionRecord; content: string }> {
		await this.ensureSchema();
		const path = normalizeVaultPath(rawPath);
		const rev = await this.db
			.prepare(`SELECT * FROM revisions WHERE path = ? AND version = ? ORDER BY id DESC LIMIT 1`)
			.bind(path, version)
			.first<RevisionRecord>();
		if (!rev) {
			throw new NotFoundError(`Revision v${version} not found for ${path}`);
		}
		if (options?.maxBytes !== undefined && rev.size > options.maxBytes) {
			throw new VaultPathError(
				`Revision "${path}" v${version} (${(rev.size / (1024 * 1024)).toFixed(2)} MB) exceeds max text read limit (${(options.maxBytes / (1024 * 1024)).toFixed(0)} MB).`,
			);
		}
		const obj = await this.bucket.get(rev.r2_key);
		if (!obj) {
			throw new NotFoundError(`Archived object missing in R2 for ${path} v${version}`);
		}
		const content = await obj.text();
		return { revision: rev, content };
	}

	async getVaultStats(): Promise<{
		latestSeq: number;
		totalFiles: number;
		markdownFiles: number;
		pdfFiles: number;
		imageFiles: number;
		totalBytes: number;
		folders: Array<{ folder: string; count: number }>;
		recentFiles: Array<{
			path: string;
			version: number;
			size: number;
			updatedAt: number;
			updatedBy: string;
		}>;
	}> {
		await this.ensureSchema();
		const [latestSeq, filesRes] = await Promise.all([
			this.getLatestSeq(),
			this.db
				.prepare(
					`SELECT path, version, size, updated_at, updated_by
					 FROM files
					 WHERE deleted = 0
					 ORDER BY updated_at DESC
					 LIMIT 5000`,
				)
				.all<{
					path: string;
					version: number;
					size: number;
					updated_at: number;
					updated_by: string;
				}>(),
		]);
		const allFiles = filesRes.results ?? [];

		const visible = allFiles.filter((f) => !isMcpProtectedPath(f.path));
		const folderCounts = new Map<string, number>();
		let markdownFiles = 0;
		let pdfFiles = 0;
		let imageFiles = 0;
		let totalBytes = 0;

		for (const file of visible) {
			totalBytes += file.size;
			if (file.path.toLowerCase().endsWith(".md")) {
				markdownFiles++;
			} else if (isPdfPath(file.path)) {
				pdfFiles++;
			} else if (isImagePath(file.path)) {
				imageFiles++;
			}
			const slashIdx = file.path.lastIndexOf("/");
			const folder = slashIdx > 0 ? file.path.slice(0, slashIdx) : "/";
			folderCounts.set(folder, (folderCounts.get(folder) ?? 0) + 1);
		}

		const folders = [...folderCounts.entries()]
			.map(([folder, count]) => ({ folder, count }))
			.sort((a, b) => b.count - a.count || a.folder.localeCompare(b.folder));

		const recentFiles = [...visible]
			.sort((a, b) => b.updated_at - a.updated_at)
			.slice(0, 10)
			.map((f) => ({
				path: f.path,
				version: f.version,
				size: f.size,
				updatedAt: f.updated_at,
				updatedBy: f.updated_by,
			}));

		return {
			latestSeq,
			totalFiles: visible.length,
			markdownFiles,
			pdfFiles,
			imageFiles,
			totalBytes,
			folders,
			recentFiles,
		};
	}

	async restoreRevision(input: {
		path: string;
		version: number;
		updatedBy: string;
	}): Promise<FileRecord> {
		await this.ensureSchema();
		const path = normalizeVaultPath(input.path);
		const rev = await this.db
			.prepare(`SELECT * FROM revisions WHERE path = ? AND version = ? ORDER BY id DESC LIMIT 1`)
			.bind(path, input.version)
			.first<RevisionRecord>();
		if (!rev) {
			throw new NotFoundError(`Revision v${input.version} not found for ${path}`);
		}
		const obj = await this.bucket.get(rev.r2_key);
		if (!obj) {
			throw new NotFoundError(`Archived object missing in R2 for ${path} v${input.version}`);
		}
		const bytes = await obj.arrayBuffer();
		const { meta, unchanged } = await this.putFile({
			path,
			data: bytes,
			contentType: guessContentType(path),
			updatedBy: input.updatedBy,
			skipNotify: true,
		});
		if (!unchanged) {
			await this.notifyHub({
				seq: meta.seq,
				path: meta.path,
				action: "restore",
				actor: input.updatedBy,
			});
		}
		return meta;
	}

	async searchNotes(options: {
		query: string;
		path?: string;
		prefix?: string;
		contextLines?: number;
		maxMatchesPerFile?: number;
		limit?: number;
	}): Promise<
		Array<{
			path: string;
			version: number;
			updatedAt: number;
			matchType: "path" | "content";
			matches?: SearchLineMatch[];
			totalMatches?: number;
			truncated?: boolean;
		}>
	> {
		await this.ensureSchema();
		const q = options.query.trim();
		if (!q) return [];
		const qLower = q.toLowerCase();
		const terms = qLower.split(/\s+/).filter(Boolean);
		const contextLines =
			options.contextLines !== undefined ? Math.max(0, Math.min(options.contextLines, 10)) : 2;

		// Single-file exact grep mode: check D1 search index first, fall back to R2 so >512 KB notes also work.
		if (options.path) {
			const targetPath = normalizeVaultPath(options.path);
			if (isMcpProtectedPath(targetPath) || !isTextNotePath(targetPath)) {
				return [];
			}
			const meta = await this.getFileMeta(targetPath);
			if (!meta || meta.deleted === 1) {
				throw new NotFoundError(`File not found: ${targetPath}`);
			}
			const indexed = await this.db
				.prepare(`SELECT version, content FROM note_search_index WHERE path = ?`)
				.bind(meta.path)
				.first<{ version: number; content: string }>();
			const text =
				indexed && indexed.version === meta.version
					? indexed.content
					: (await this.readNoteText(meta.path, { maxBytes: MAX_SEARCH_SINGLE_FILE_BYTES }))
							.content;
			const maxMatches =
				options.maxMatchesPerFile !== undefined
					? Math.max(1, Math.min(options.maxMatchesPerFile, 50))
					: 20;
			const extracted = extractLineMatches(text, qLower, terms, {
				contextLines,
				maxMatches,
			});
			if (extracted.totalMatches === 0) return [];
			return [
				{
					path: meta.path,
					version: meta.version,
					updatedAt: meta.updated_at,
					matchType: "content",
					matches: extracted.matches,
					totalMatches: extracted.totalMatches,
					...(extracted.truncated ? { truncated: true } : {}),
				},
			];
		}

		const maxResults = Math.max(1, Math.min(options.limit ?? 20, 50));
		const maxMatches =
			options.maxMatchesPerFile !== undefined
				? Math.max(1, Math.min(options.maxMatchesPerFile, 50))
				: 5;

		await this.catchUpSearchIndex().catch((err) => {
			console.warn("Search index catch-up skipped:", err);
		});

		const normalizedPrefix = cleanOptionalPrefix(options.prefix);
		const prefixLike = normalizedPrefix ? `${normalizedPrefix.replace(/[%_\\]/g, "\\$&")}/%` : "";
		const pathSql = normalizedPrefix
			? `SELECT f.path, f.version, f.updated_at
			   FROM files f
			   LEFT JOIN note_search_index i ON i.path = f.path
			   WHERE f.deleted = 0
			     AND (f.path = ? OR f.path LIKE ? ESCAPE '\\')
			     AND (
			       instr(COALESCE(i.path_lower, lower(f.path)), ?) > 0
			       OR instr(f.path, ?) > 0
			     )
			   ORDER BY f.updated_at DESC
			   LIMIT ?`
			: `SELECT f.path, f.version, f.updated_at
			   FROM files f
			   LEFT JOIN note_search_index i ON i.path = f.path
			   WHERE f.deleted = 0
			     AND (
			       instr(COALESCE(i.path_lower, lower(f.path)), ?) > 0
			       OR instr(f.path, ?) > 0
			     )
			   ORDER BY f.updated_at DESC
			   LIMIT ?`;
		const pathLimit = Math.max(maxResults * 4, 50);
		const pathStmt = normalizedPrefix
			? this.db.prepare(pathSql).bind(normalizedPrefix, prefixLike, qLower, q, pathLimit)
			: this.db.prepare(pathSql).bind(qLower, q, pathLimit);
		const pathRows =
			(await pathStmt.all<{ path: string; version: number; updated_at: number }>()).results ?? [];

		const results: Array<{
			path: string;
			version: number;
			updatedAt: number;
			matchType: "path" | "content";
			matches?: SearchLineMatch[];
			totalMatches?: number;
			truncated?: boolean;
		}> = [];
		const matchedPaths = new Set<string>();

		// 1. Filename / path matches first.
		for (const file of pathRows) {
			if (isMcpProtectedPath(file.path)) continue;
			results.push({
				path: file.path,
				version: file.version,
				updatedAt: file.updated_at,
				matchType: "path",
			});
			matchedPaths.add(file.path);
			if (results.length >= maxResults) return results;
		}

		const queryIndexedRows = async (
			whereSql: string,
			bindings: Array<string | number>,
			totalRowLimit: number,
		) => {
			const prefixClause = normalizedPrefix ? `AND (f.path = ? OR f.path LIKE ? ESCAPE '\\')` : "";
			const collected: Array<{
				path: string;
				version: number;
				updated_at: number;
				content: string;
			}> = [];
			let scannedBytes = 0;
			let offset = 0;

			while (collected.length < totalRowLimit && scannedBytes < MAX_SEARCH_SCAN_BYTES) {
				const pageSize = Math.min(MAX_SEARCH_QUERY_PAGE_ROWS, totalRowLimit - collected.length);
				const sql = `
					SELECT f.path, f.version, f.updated_at, i.content
					FROM note_search_index i
					JOIN files f ON f.path = i.path
					WHERE f.deleted = 0
					  ${prefixClause}
					  AND (${whereSql})
					ORDER BY f.updated_at DESC, f.path ASC
					LIMIT ? OFFSET ?
				`;
				const allBinds: Array<string | number> = normalizedPrefix
					? [normalizedPrefix, prefixLike, ...bindings, pageSize, offset]
					: [...bindings, pageSize, offset];
				const res = await this.db
					.prepare(sql)
					.bind(...allBinds)
					.all<{ path: string; version: number; updated_at: number; content: string }>();
				const page = res.results ?? [];
				for (const row of page) {
					collected.push(row);
					scannedBytes += row.content.length;
					if (scannedBytes >= MAX_SEARCH_SCAN_BYTES) break;
				}
				if (page.length < pageSize) break;
				offset += page.length;
			}
			return collected;
		};

		// 2. Exact phrase content matches in D1 SQLite index (zero R2 reads).
		const phraseRows = await queryIndexedRows(
			`instr(COALESCE(i.content_lower, lower(i.content)), ?) > 0`,
			[qLower],
			maxResults * 2,
		);
		for (const row of phraseRows) {
			if (matchedPaths.has(row.path) || isMcpProtectedPath(row.path)) continue;
			const extracted = extractLineMatches(row.content, qLower, terms, {
				contextLines,
				maxMatches,
			});
			results.push({
				path: row.path,
				version: row.version,
				updatedAt: row.updated_at,
				matchType: "content",
				matches: extracted.matches,
				totalMatches: extracted.totalMatches,
				...(extracted.truncated ? { truncated: true } : {}),
			});
			matchedPaths.add(row.path);
			if (results.length >= maxResults) return results;
		}

		// 3. Multi-term AND matching across path + content if fewer than maxResults hits were found.
		if (terms.length > 1 && results.length < maxResults) {
			const andClause = terms
				.slice(0, 6)
				.map(
					() =>
						`instr(COALESCE(i.path_lower, lower(i.path)) || char(10) || COALESCE(i.content_lower, lower(i.content)), ?) > 0`,
				)
				.join(" AND ");
			const tokenRows = await queryIndexedRows(andClause, terms.slice(0, 6), maxResults * 2);
			for (const row of tokenRows) {
				if (matchedPaths.has(row.path) || isMcpProtectedPath(row.path)) continue;
				const allInPath = terms.every((t) => row.path.toLowerCase().includes(t));
				const extracted = allInPath
					? null
					: extractLineMatches(row.content, qLower, terms, {
							contextLines,
							maxMatches,
						});
				results.push({
					path: row.path,
					version: row.version,
					updatedAt: row.updated_at,
					matchType: allInPath ? "path" : "content",
					...(extracted
						? {
								matches: extracted.matches,
								totalMatches: extracted.totalMatches,
								...(extracted.truncated ? { truncated: true } : {}),
							}
						: {}),
				});
				matchedPaths.add(row.path);
				if (results.length >= maxResults) return results;
			}
		}

		return results;
	}

	async getR2Usage(options: {
		accountId?: string;
		apiToken?: string;
		quotaGb?: string | number;
		forceRefresh?: boolean;
	}): Promise<R2UsageReport> {
		await this.ensureSchema();
		const now = Date.now();
		const accountId = options.accountId?.trim() || "";
		const apiToken = options.apiToken?.trim() || "";
		const storedQuotaGb = await this.getStoredQuotaGb();
		const effectiveQuotaGb = storedQuotaGb ?? options.quotaGb;
		const quotaBytes = resolveR2QuotaBytes(effectiveQuotaGb);
		const quotaGb = Math.round((quotaBytes / BYTES_PER_GB) * 100) / 100;
		const cacheKey = `${accountId}:${apiToken ? "cf" : "d1"}:${quotaBytes}`;

		if (!options.forceRefresh) {
			const hit = r2UsageCache.get(cacheKey);
			if (hit && hit.expiresAt > now) {
				return { ...hit.report, cached: true };
			}
		}

		const [filesRow, revisionsRow] = await Promise.all([
			this.db
				.prepare(
					`SELECT COALESCE(SUM(size), 0) AS bytes, COUNT(*) AS cnt FROM files WHERE deleted = 0`,
				)
				.first<{ bytes: number; cnt: number }>(),
			this.db
				.prepare(`SELECT COALESCE(SUM(size), 0) AS bytes, COUNT(*) AS cnt FROM revisions`)
				.first<{ bytes: number; cnt: number }>(),
		]);

		const filesBytes = Number(filesRow?.bytes ?? 0);
		const filesCount = Number(filesRow?.cnt ?? 0);
		const revisionsBytes = Number(revisionsRow?.bytes ?? 0);
		const revisionsCount = Number(revisionsRow?.cnt ?? 0);

		const toPercent = (bytes: number) => Math.round((bytes / quotaBytes) * 10_000) / 100;

		let apiError: string | undefined;
		if (apiToken && accountId) {
			try {
				const res = await fetch(
					`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/r2/metrics`,
					{
						method: "GET",
						headers: {
							Authorization: `Bearer ${apiToken}`,
							"Content-Type": "application/json",
						},
						signal: AbortSignal.timeout(R2_METRICS_TIMEOUT_MS),
					},
				);
				if (!res.ok) {
					apiError = `Cloudflare API HTTP ${res.status}`;
				} else {
					const payload = (await res.json()) as {
						success?: boolean;
						errors?: Array<{ message?: string }>;
						result?: {
							standard?: {
								published?: { objects?: number; payloadSize?: number };
								uploaded?: { objects?: number; payloadSize?: number };
							};
							infrequentAccess?: {
								published?: { objects?: number; payloadSize?: number };
								uploaded?: { objects?: number; payloadSize?: number };
							};
						};
					};
					if (payload.success === false || !payload.result) {
						console.warn("Cloudflare R2 metrics error payload:", payload.errors);
						apiError = "Cloudflare R2 metrics API error";
					} else {
						const std = payload.result.standard;
						const ia = payload.result.infrequentAccess;
						const publishedBytes =
							Number(std?.published?.payloadSize ?? 0) + Number(ia?.published?.payloadSize ?? 0);
						const uploadedBytes =
							Number(std?.uploaded?.payloadSize ?? 0) + Number(ia?.uploaded?.payloadSize ?? 0);
						const objectCount =
							Number(std?.published?.objects ?? 0) +
							Number(std?.uploaded?.objects ?? 0) +
							Number(ia?.published?.objects ?? 0) +
							Number(ia?.uploaded?.objects ?? 0);
						const usedBytes = publishedBytes + uploadedBytes;
						const report: R2UsageReport = {
							source: "cloudflare-api",
							usedBytes,
							freeQuotaBytes: quotaBytes,
							quotaGb,
							usedPercent: toPercent(usedBytes),
							objectCount,
							publishedBytes,
							uploadedBytes,
							filesBytes,
							revisionsBytes,
							cached: false,
							checkedAt: now,
						};
						setR2UsageCache(cacheKey, now + R2_USAGE_CACHE_TTL_MS, report);
						return report;
					}
				}
			} catch (err) {
				console.warn("Cloudflare R2 metrics request failed:", err);
				apiError = "Cloudflare R2 metrics request failed";
			}
		}

		const estimatedBytes = filesBytes + revisionsBytes;
		const estimateReport: R2UsageReport = {
			source: "d1-estimate",
			usedBytes: estimatedBytes,
			freeQuotaBytes: quotaBytes,
			quotaGb,
			usedPercent: toPercent(estimatedBytes),
			objectCount: filesCount + revisionsCount,
			publishedBytes: estimatedBytes,
			uploadedBytes: 0,
			filesBytes,
			revisionsBytes,
			cached: false,
			checkedAt: now,
			...(apiError ? { apiError } : {}),
		};
		setR2UsageCache(cacheKey, now + R2_USAGE_CACHE_TTL_MS, estimateReport);
		return estimateReport;
	}

	async getQuotaStopPercent(): Promise<number> {
		await this.ensureSchema();
		const row = await this.db
			.prepare(`SELECT value FROM sync_meta WHERE key = 'r2_quota_stop_percent'`)
			.first<{ value: number }>();
		if (!row || !Number.isFinite(row.value)) return 95;
		return Math.max(0, Math.min(100, Math.round(row.value)));
	}

	async setQuotaStopPercent(percent: number): Promise<number> {
		await this.ensureSchema();
		const normalized = Number.isFinite(percent)
			? Math.max(0, Math.min(100, Math.round(percent)))
			: 95;
		await this.db
			.prepare(`INSERT OR REPLACE INTO sync_meta (key, value) VALUES ('r2_quota_stop_percent', ?)`)
			.bind(normalized)
			.run();
		return normalized;
	}

	async getStoredQuotaGb(): Promise<number | null> {
		await this.ensureSchema();
		const row = await this.db
			.prepare(`SELECT value FROM sync_meta WHERE key = 'r2_quota_bytes'`)
			.first<{ value: number }>();
		if (!row || !Number.isFinite(row.value) || row.value <= 0) return null;
		return Math.round((row.value / BYTES_PER_GB) * 100) / 100;
	}

	async setStoredQuotaGb(quotaGb: number | null): Promise<number | null> {
		await this.ensureSchema();
		if (quotaGb === null || !Number.isFinite(quotaGb) || quotaGb <= 0) {
			await this.db.prepare(`DELETE FROM sync_meta WHERE key = 'r2_quota_bytes'`).run();
			return null;
		}
		const clamped = Math.max(MIN_R2_QUOTA_GB, Math.min(MAX_R2_QUOTA_GB, quotaGb));
		const bytes = Math.round(clamped * BYTES_PER_GB);
		await this.db
			.prepare(`INSERT OR REPLACE INTO sync_meta (key, value) VALUES ('r2_quota_bytes', ?)`)
			.bind(bytes)
			.run();
		return Math.round((bytes / BYTES_PER_GB) * 100) / 100;
	}

	async assertWithinR2Quota(options: {
		accountId?: string;
		apiToken?: string;
		quotaGb?: string | number;
		incomingBytes?: number;
	}): Promise<void> {
		const stopPercent = await this.getQuotaStopPercent();
		if (stopPercent <= 0) return;
		const usage = await this.getR2Usage({
			accountId: options.accountId,
			apiToken: options.apiToken,
			quotaGb: options.quotaGb,
			forceRefresh: false,
		});
		const extraBytes =
			typeof options.incomingBytes === "number" &&
			Number.isFinite(options.incomingBytes) &&
			options.incomingBytes > 0
				? options.incomingBytes
				: 0;
		const projectedPercent =
			Math.round(((usage.usedBytes + extraBytes) / usage.freeQuotaBytes) * 10_000) / 100;
		if (usage.usedPercent >= stopPercent || projectedPercent >= stopPercent) {
			const quotaGb = usage.freeQuotaBytes / BYTES_PER_GB;
			const quotaLabel = Number.isInteger(quotaGb) ? String(quotaGb) : quotaGb.toFixed(1);
			const effectivePercent = Math.max(usage.usedPercent, projectedPercent);
			throw new QuotaExceededError(
				`R2 storage usage (${effectivePercent.toFixed(1)}%) reached protection limit (${stopPercent}%) of ${quotaLabel} GB. Write blocked to avoid overage; delete unused files, raise R2_QUOTA_GB, or adjust quotaStopPercent in Obsidian settings.`,
			);
		}
	}

	async listFilePaths(prefix?: string, limit = 5000): Promise<string[]> {
		await this.ensureSchema();
		const normalizedPrefix = cleanOptionalPrefix(prefix);
		if (normalizedPrefix) {
			const prefixLike = `${normalizedPrefix.replace(/[%_\\]/g, "\\$&")}/%`;
			const rows = await this.db
				.prepare(
					`SELECT path FROM files
					 WHERE deleted = 0 AND (path = ? OR path LIKE ? ESCAPE '\\')
					 ORDER BY path ASC
					 LIMIT ?`,
				)
				.bind(normalizedPrefix, prefixLike, limit)
				.all<{ path: string }>();
			return (rows.results ?? []).map((r) => r.path);
		}
		const rows = await this.db
			.prepare(
				`SELECT path FROM files
				 WHERE deleted = 0
				 ORDER BY path ASC
				 LIMIT ?`,
			)
			.bind(limit)
			.all<{ path: string }>();
		return (rows.results ?? []).map((r) => r.path);
	}

	async getAgentsMarkdown(): Promise<string | null> {
		const cached = agentsMdCache.get(this.db);
		const now = Date.now();
		if (cached && cached.expiresAt > now) {
			return cached.content;
		}
		await this.ensureSchema();
		let content: string | null = null;
		try {
			const row = await this.db
				.prepare(
					`SELECT path, size, r2_key
					 FROM files
					 WHERE deleted = 0 AND lower(path) = 'agents.md'
					 ORDER BY CASE WHEN path = 'AGENTS.md' THEN 0 ELSE 1 END, updated_at DESC
					 LIMIT 1`,
				)
				.first<{ path: string; size: number; r2_key: string | null }>();
			if (row && row.size <= MAX_SEARCH_SINGLE_FILE_BYTES) {
				const obj = await this.bucket.get(resolveFileR2Key(row));
				if (obj) {
					const trimmed = (await obj.text()).trim();
					if (trimmed) {
						content = trimmed;
					}
				}
			}
		} catch {
			// Ignore missing or unreadable AGENTS.md
		}
		agentsMdCache.set(this.db, {
			expiresAt: now + AGENTS_CACHE_TTL_MS,
			content,
		});
		return content;
	}

	async listTreeEntries(
		prefix?: string,
		limit = 5000,
	): Promise<Array<{ path: string; size: number; updated_at: number }>> {
		await this.ensureSchema();
		const cleanPrefix = prefix ? prefix.trim().replace(/^[/\\]+|[/\\]+$/g, "") : "";
		if (cleanPrefix) {
			const normalizedPrefix = normalizeVaultPath(cleanPrefix);
			const prefixLike = `${normalizedPrefix.replace(/[%_\\]/g, "\\$&")}/%`;
			const rows = await this.db
				.prepare(
					`SELECT path, size, updated_at
					 FROM files
					 WHERE deleted = 0 AND (path = ? OR path LIKE ? ESCAPE '\\')
					 ORDER BY path ASC
					 LIMIT ?`,
				)
				.bind(normalizedPrefix, prefixLike, limit)
				.all<{ path: string; size: number; updated_at: number }>();
			return rows.results ?? [];
		}
		const rows = await this.db
			.prepare(
				`SELECT path, size, updated_at
				 FROM files
				 WHERE deleted = 0
				 ORDER BY path ASC
				 LIMIT ?`,
			)
			.bind(limit)
			.all<{ path: string; size: number; updated_at: number }>();
		return rows.results ?? [];
	}
}
