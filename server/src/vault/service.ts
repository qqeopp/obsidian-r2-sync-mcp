import { sha256Hex } from "../auth/crypto.ts";
import { SYNC_HUB_NAME, type SyncHub } from "../sync/hub.ts";
import {
	ConflictError,
	type FileRecord,
	guessContentType,
	isAgentsInstructionPath,
	isImagePath,
	isMcpProtectedPath,
	isOfficeContentType,
	isOfficeDocPath,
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

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const initPromises = new WeakMap<D1Database, Promise<void>>();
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
const MAX_AGENTS_MD_BYTES = MAX_INDEX_TEXT_BYTES;
const MAX_SEARCH_SINGLE_FILE_BYTES = 10 * 1024 * 1024;
const MAX_SEARCH_QUERY_PAGE_ROWS = 10;
const MAX_SEARCH_SCAN_BYTES = 10 * 1024 * 1024;
const MAX_REVISION_PRUNE_CHUNK = 50;
const MULTIPART_STALE_MS = 24 * 60 * 60 * 1000;
const MULTIPART_GC_INTERVAL_MS = 10 * 60 * 1000;
const SEARCH_INDEX_CATCHUP_BATCH = 35;
const SEARCH_CATCHUP_COOLDOWN_MS = 60_000;
const MAX_LIST_QUERY_LIMIT = 5005;
const DEFAULT_R2_QUOTA_GB = 10;
const MIN_R2_QUOTA_GB = 0.1;
const MAX_R2_QUOTA_GB = 10000;
const BYTES_PER_GB = 1000 * 1000 * 1000;
const R2_USAGE_CACHE_TTL_MS = 60_000;
const R2_POLICY_CACHE_TTL_MS = 60_000;
const R2_USAGE_CACHE_MAX_ENTRIES = 16;
const R2_METRICS_TIMEOUT_MS = 5_000;
const TRANSIENT_ABORT_ERROR_REGEX =
	/timeout|timed out|network|fetch failed|50[234]|52[0-9]|53[0-9]|429|temporarily|overload|ECONNRESET|ETIMEDOUT/i;
const PROTECTED_SQL_CLAUSES = [
	`lower(path) <> '.obsidian' AND lower(path) NOT LIKE '.obsidian/%' AND lower(path) NOT LIKE '%/.obsidian' AND lower(path) NOT LIKE '%/.obsidian/%'`,
	`lower(path) <> '.trash' AND lower(path) NOT LIKE '.trash/%' AND lower(path) NOT LIKE '%/.trash' AND lower(path) NOT LIKE '%/.trash/%'`,
	`lower(path) <> '_versions' AND lower(path) NOT LIKE '\\_versions/%' ESCAPE '\\' AND lower(path) NOT LIKE '%/\\_versions' ESCAPE '\\' AND lower(path) NOT LIKE '%/\\_versions/%' ESCAPE '\\'`,
] as const;

function protectedSqlFilter(alias?: string): string {
	if (!alias) return PROTECTED_SQL_CLAUSES.join(" AND ");
	return PROTECTED_SQL_CLAUSES.map((clause) =>
		clause.replaceAll("lower(path)", `lower(${alias}.path)`),
	).join(" AND ");
}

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

export interface QuotaCheckOptions {
	accountId?: string;
	apiToken?: string;
	quotaGb?: string | number;
}

const r2UsageCaches = new WeakMap<
	D1Database,
	Map<string, { expiresAt: number; report: R2UsageReport }>
>();
const r2UsageInFlight = new WeakMap<D1Database, Map<string, Promise<R2UsageReport>>>();
const r2PolicyCaches = new WeakMap<
	D1Database,
	{ expiresAt: number; stopPercent: number; storedQuotaGb: number | null }
>();
const lastSearchCatchupClean = new WeakMap<D1Database, { expiresAt: number; cleanSeq: number }>();
const AGENTS_CACHE_TTL_MS = 60_000;
const MAX_MATCH_LINE_CHARS = 400;
const agentsMdCache = new WeakMap<D1Database, { expiresAt: number; content: string | null }>();
const lastMultipartGcAt = new WeakMap<D1Database, number>();

function getR2UsageCacheMap(
	db: D1Database,
): Map<string, { expiresAt: number; report: R2UsageReport }> {
	let map = r2UsageCaches.get(db);
	if (!map) {
		map = new Map();
		r2UsageCaches.set(db, map);
	}
	return map;
}

function getR2UsageInFlightMap(db: D1Database): Map<string, Promise<R2UsageReport>> {
	let map = r2UsageInFlight.get(db);
	if (!map) {
		map = new Map();
		r2UsageInFlight.set(db, map);
	}
	return map;
}

function cleanOptionalPrefix(prefix?: string): string {
	const trimmed = prefix ? prefix.trim().replace(/^[/\\]+|[/\\]+$/g, "") : "";
	return trimmed ? normalizeVaultPath(trimmed) : "";
}

function setR2UsageCache(
	db: D1Database,
	cacheKey: string,
	expiresAt: number,
	report: R2UsageReport,
): void {
	const cache = getR2UsageCacheMap(db);
	if (!cache.has(cacheKey) && cache.size >= R2_USAGE_CACHE_MAX_ENTRIES) {
		const oldestKey = cache.keys().next().value;
		if (oldestKey !== undefined) {
			cache.delete(oldestKey);
		}
	}
	cache.set(cacheKey, { expiresAt, report });
}

function adjustR2UsageCache(
	db: D1Database,
	delta: {
		filesBytes?: number;
		revisionsBytes?: number;
		uploadedBytes?: number;
		objectCount?: number;
	},
): void {
	const filesDelta = delta.filesBytes ?? 0;
	const revisionsDelta = delta.revisionsBytes ?? 0;
	const uploadedDelta = delta.uploadedBytes ?? 0;
	const objectDelta = delta.objectCount ?? 0;
	if (filesDelta === 0 && revisionsDelta === 0 && uploadedDelta === 0 && objectDelta === 0) return;

	const cache = r2UsageCaches.get(db);
	if (!cache || cache.size === 0) return;

	const now = Date.now();
	for (const [key, entry] of cache.entries()) {
		if (entry.expiresAt <= now) {
			cache.delete(key);
			continue;
		}
		const prev = entry.report;
		const publishedDelta = filesDelta + revisionsDelta;
		const uploadedBytes = Math.max(0, prev.uploadedBytes + uploadedDelta);
		const actualUploadedDelta = uploadedBytes - prev.uploadedBytes;
		const publishedBytes = Math.max(0, prev.publishedBytes + publishedDelta);
		const usedBytes = Math.max(0, prev.usedBytes + publishedDelta + actualUploadedDelta);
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
			uploadedBytes,
			filesBytes,
			revisionsBytes,
			objectCount,
			usedPercent,
		};
	}
}

function advanceSearchCatchupCleanSeq(db: D1Database, prevSeq: number, nextSeq: number): void {
	const cached = lastSearchCatchupClean.get(db);
	if (!cached) return;
	if (cached.cleanSeq === prevSeq) {
		cached.cleanSeq = nextSeq;
	} else {
		lastSearchCatchupClean.delete(db);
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
			await this.hub.getByName(SYNC_HUB_NAME).broadcast({
				type: "sync",
				...event,
				timestamp: Date.now(),
			});
		} catch (err) {
			console.warn("SyncHub broadcast skipped:", err);
		}
	}

	async ensureSchema(): Promise<void> {
		const existing = initPromises.get(this.db);
		if (existing) return existing;
		const promise = this.runEnsureSchema().catch((err) => {
			initPromises.delete(this.db);
			throw err;
		});
		initPromises.set(this.db, promise);
		return promise;
	}

	private async runEnsureSchema(): Promise<void> {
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
			this.db.prepare(
				`CREATE INDEX IF NOT EXISTS idx_files_deleted_updated ON files (deleted, updated_at DESC, path ASC)`,
			),
			this.db.prepare(
				`CREATE INDEX IF NOT EXISTS idx_files_lower_path ON files (deleted, lower(path))`,
			),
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
			this.db.prepare(
				`CREATE INDEX IF NOT EXISTS idx_revisions_path_version_id ON revisions (path, version DESC, id DESC)`,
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
		const now = Date.now();
		const cachedClean = lastSearchCatchupClean.get(this.db);
		const seqBefore = await this.getLatestSeq();
		if (cachedClean && cachedClean.expiresAt > now && cachedClean.cleanSeq === seqBefore) {
			return 0;
		}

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
				   AND ${protectedSqlFilter("f")}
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

		const rawPending = pendingRes.results ?? [];
		const candidates = rawPending.filter((f) => shouldIndexText(f.path, f.size));
		if (candidates.length === 0) {
			if (rawPending.length < budget) {
				lastSearchCatchupClean.set(this.db, {
					expiresAt: Date.now() + SEARCH_CATCHUP_COOLDOWN_MS,
					cleanSeq: seqBefore,
				});
			}
			return 0;
		}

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
		if (rawPending.length < budget) {
			lastSearchCatchupClean.set(this.db, {
				expiresAt: Date.now() + SEARCH_CATCHUP_COOLDOWN_MS,
				cleanSeq: seqBefore,
			});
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
		const safeLimit = Math.max(1, Math.min(options?.limit ?? 1000, MAX_LIST_QUERY_LIMIT));
		const conditions: string[] = [];
		const bindings: Array<string | number> = [];

		if (!(options?.includeDeleted ?? false)) {
			conditions.push(`deleted = 0`);
		}

		if (options?.excludeProtected) {
			conditions.push(...PROTECTED_SQL_CLAUSES);
		}

		if (options?.prefix) {
			const normalizedPrefix = cleanOptionalPrefix(options.prefix);
			if (normalizedPrefix) {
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
		const rows = res.results ?? [];
		return options?.excludeProtected ? rows.filter((f) => !isMcpProtectedPath(f.path)) : rows;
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
		atomicArchiveReason?: "overwrite" | "delete" | "conflict";
		uploadedBytesDelta?: number;
	}): Promise<{ record: FileRecord; archivedAtomically: boolean }> {
		const nextVersion = input.existing ? input.existing.version + 1 : 1;
		const now = Date.now();
		const archiveOld =
			input.atomicArchiveReason && input.existing && input.existing.deleted === 0
				? input.existing
				: null;
		const archiveOldKey = archiveOld ? resolveFileR2Key(archiveOld) : null;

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

		const stmts: D1PreparedStatement[] = [
			writeStmt,
			this.db.prepare(
				`UPDATE sync_meta SET value = value + 1 WHERE key = 'last_seq' AND changes() = 1`,
			),
		];
		if (archiveOld && archiveOldKey && input.atomicArchiveReason) {
			stmts.push(
				this.db
					.prepare(
						`INSERT INTO revisions (path, version, sha256, size, r2_key, reason, created_at, created_by)
						 SELECT ?, ?, ?, ?, ?, ?, ?, ?
						 WHERE changes() = 1`,
					)
					.bind(
						archiveOld.path,
						archiveOld.version,
						archiveOld.sha256,
						archiveOld.size,
						archiveOldKey,
						input.atomicArchiveReason,
						now,
						input.updatedBy,
					),
			);
		}
		stmts.push(this.db.prepare(`SELECT * FROM files WHERE path = ?`).bind(input.path));

		const batchRes = await this.db.batch(stmts);
		const writeRes = batchRes[0];
		const fetchRes = batchRes[batchRes.length - 1];

		const latest = (fetchRes.results?.[0] as FileRecord | undefined) ?? null;
		if ((writeRes.meta.changes ?? 0) !== 1 || !latest) {
			throw new ConflictError(`Concurrent modification detected for ${input.path}`, latest);
		}

		const archivedAtomically = Boolean(archiveOld && archiveOldKey);
		const oldActiveBytes = input.existing && input.existing.deleted === 0 ? input.existing.size : 0;
		const objectDelta =
			(input.existing && input.existing.deleted === 0 ? 0 : 1) + (archivedAtomically ? 1 : 0);
		adjustR2UsageCache(this.db, {
			filesBytes: input.size - oldActiveBytes,
			revisionsBytes: archivedAtomically && archiveOld ? archiveOld.size : 0,
			uploadedBytes: input.uploadedBytesDelta ?? 0,
			objectCount: objectDelta,
		});
		return { record: latest, archivedAtomically };
	}

	private async planPreviousObjectDisposition(
		existing: FileRecord,
		reason: "overwrite" | "delete" | "conflict",
		actor: string,
		nextSize?: number,
	): Promise<"skip-oversize" | "skip-coalesce" | "atomic-objects" | "legacy"> {
		if (existing.size > MAX_ARCHIVE_BYTES) {
			return "skip-oversize";
		}

		if (reason === "overwrite" && existing.updated_by === actor) {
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
					return "skip-coalesce";
				}
			}
		}

		return resolveFileR2Key(existing).startsWith("objects/") ? "atomic-objects" : "legacy";
	}

	private async cleanupOrphanDerivedCaches(
		path: string,
		sha256: string,
		contentType?: string | null,
	): Promise<void> {
		if (!sha256) return;
		const checkPdf =
			isPdfPath(path) || (contentType?.toLowerCase().startsWith("application/pdf") ?? false);
		const checkOffice = isOfficeDocPath(path) || isOfficeContentType(contentType);
		if (!checkPdf && !checkOffice) return;

		const normalizedSha = sha256.toLowerCase();
		const refRow = await this.db
			.prepare(
				`SELECT (
					EXISTS(SELECT 1 FROM files WHERE deleted = 0 AND sha256 = ?)
					OR EXISTS(SELECT 1 FROM revisions WHERE sha256 = ?)
				) AS has_ref`,
			)
			.bind(normalizedSha, normalizedSha)
			.first<{ has_ref: number }>();
		if (refRow && refRow.has_ref === 1) return;

		const deletes: Promise<unknown>[] = [];
		if (checkPdf) {
			deletes.push(this.bucket.delete(r2PdfCacheKey(normalizedSha)).catch(() => {}));
		}
		if (checkOffice) {
			deletes.push(this.bucket.delete(r2DocCacheKey(normalizedSha)).catch(() => {}));
		}
		await Promise.all(deletes);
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
			adjustR2UsageCache(this.db, { revisionsBytes: -prunedBytes, objectCount: -prunedCount });
		}
		if ((isPdfPath(path) || isOfficeDocPath(path)) && prunedShas.size > 0) {
			await Promise.all([...prunedShas].map((sha) => this.cleanupOrphanDerivedCaches(path, sha)));
		}
	}

	/**
	 * Prunes revisions older than MAX_REVISION_AGE_MS (90d) on soft-deleted files
	 * while retaining the single most recent recovery snapshot per deleted path.
	 * Designed to be invoked periodically by the Worker's scheduled() handler.
	 */
	async pruneExpiredDeletedRevisions(batchLimit = 50): Promise<number> {
		await this.ensureSchema();
		const safeLimit = Math.max(1, Math.min(batchLimit, MAX_REVISION_PRUNE_CHUNK));
		const cutoff = Date.now() - MAX_REVISION_AGE_MS;
		const res = await this.db
			.prepare(
				`SELECT id, path, r2_key, sha256, size
				 FROM (
				   SELECT r.id, r.path, r.r2_key, r.sha256, r.size, r.created_at,
				          ROW_NUMBER() OVER (PARTITION BY r.path ORDER BY r.version DESC, r.id DESC) AS rn
				   FROM revisions r
				   JOIN files f ON f.path = r.path
				   WHERE f.deleted = 1
				 )
				 WHERE rn > 1 AND created_at < ?
				 ORDER BY created_at ASC
				 LIMIT ?`,
			)
			.bind(cutoff, safeLimit)
			.all<{ id: number; path: string; r2_key: string; sha256: string; size: number }>();
		const rows = res.results ?? [];
		if (rows.length === 0) return 0;

		const placeholders = rows.map(() => "?").join(", ");
		await this.db
			.prepare(`DELETE FROM revisions WHERE id IN (${placeholders})`)
			.bind(...rows.map((r) => r.id))
			.run();
		await this.bucket.delete(rows.map((r) => r.r2_key)).catch((err) => {
			console.warn("Expired deleted-file revision R2 blob cleanup skipped:", err);
		});

		let prunedBytes = 0;
		const derivedCandidates = new Map<string, string>();
		for (const row of rows) {
			prunedBytes += row.size;
			if (isPdfPath(row.path) || isOfficeDocPath(row.path)) {
				derivedCandidates.set(row.sha256.toLowerCase(), row.path);
			}
		}
		adjustR2UsageCache(this.db, { revisionsBytes: -prunedBytes, objectCount: -rows.length });
		if (derivedCandidates.size > 0) {
			await Promise.all(
				[...derivedCandidates.entries()].map(([sha, p]) => this.cleanupOrphanDerivedCaches(p, sha)),
			);
		}
		return rows.length;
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
			await this.cleanupOrphanDerivedCaches(
				existing.path,
				existing.sha256,
				existing.content_type,
			).catch(() => {});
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
					await this.cleanupOrphanDerivedCaches(
						existing.path,
						existing.sha256,
						existing.content_type,
					).catch(() => {});
					return false;
				}
			}
		}

		let archiveKey = oldKey;
		const isLegacyKey = !oldKey.startsWith("objects/");
		if (isLegacyKey) {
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
		} else {
			const head = await this.bucket.head(oldKey);
			if (!head) return false;
		}

		try {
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
		} catch (err) {
			if (isLegacyKey) {
				await this.bucket.delete(archiveKey).catch(() => {});
			}
			throw err;
		}

		if (isLegacyKey) {
			// Delete legacy vault/* source only AFTER revision metadata is safely persisted in D1.
			await this.bucket.delete(oldKey).catch(() => {});
		}

		adjustR2UsageCache(this.db, { revisionsBytes: existing.size, objectCount: 1 });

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
		expectedSha256?: string;
		updatedBy: string;
		skipNotify?: boolean;
		quotaCheck?: QuotaCheckOptions;
	}): Promise<{ meta: FileRecord; unchanged: boolean }> {
		await this.ensureSchema();
		const path = normalizeVaultPath(input.path);
		if (input.expectedSha256 !== undefined && !SHA256_HEX_REGEX.test(input.expectedSha256)) {
			throw new VaultPathError("Invalid X-Content-Sha256 digest");
		}
		const bytes =
			typeof input.data === "string"
				? textEncoder.encode(input.data)
				: input.data instanceof Uint8Array
					? input.data
					: new Uint8Array(input.data);
		const size = bytes.byteLength;
		const sha256 = await sha256Hex(bytes);
		if (input.expectedSha256 !== undefined && sha256 !== input.expectedSha256.toLowerCase()) {
			throw new VaultPathError(`Content SHA-256 mismatch for ${path}`);
		}
		const contentType = sanitizeContentType(input.contentType, path);
		const existing = await this.getFileMeta(path);

		this.assertBaseVersion(path, existing, input.baseVersion);

		if (existing && existing.deleted === 0 && existing.sha256 === sha256) {
			return { meta: existing, unchanged: true };
		}

		if (input.quotaCheck) {
			await this.assertWithinR2Quota({ ...input.quotaCheck, incomingBytes: size });
		}

		const disposition =
			existing && existing.deleted === 0
				? await this.planPreviousObjectDisposition(existing, "overwrite", input.updatedBy, size)
				: null;

		const stagedKey = r2ObjectKey();
		await this.bucket.put(stagedKey, bytes, {
			httpMetadata: { contentType },
		});

		let record: FileRecord;
		let archived = false;
		try {
			const writeOut = await this.recordFileWrite({
				path,
				sha256,
				size,
				contentType,
				existing,
				updatedBy: input.updatedBy,
				r2Key: stagedKey,
				atomicArchiveReason: disposition === "atomic-objects" ? "overwrite" : undefined,
			});
			record = writeOut.record;
			archived = writeOut.archivedAtomically;
		} catch (err) {
			await this.bucket.delete(stagedKey).catch(() => {});
			throw err;
		}

		if (existing && existing.deleted === 0) {
			if (disposition === "skip-oversize" || disposition === "skip-coalesce") {
				await this.bucket.delete(resolveFileR2Key(existing)).catch(() => {});
				await this.cleanupOrphanDerivedCaches(
					existing.path,
					existing.sha256,
					existing.content_type,
				).catch(() => {});
			} else if (disposition === "legacy") {
				archived = await this.archivePreviousObject(existing, "overwrite", input.updatedBy, {
					nextSize: size,
					deferPrune: true,
				}).catch((err) => {
					console.warn("Previous revision archive skipped after write:", err);
					return false;
				});
			}
		}

		if (isAgentsInstructionPath(record.path)) {
			agentsMdCache.delete(this.db);
		}

		const sideEffects: Promise<unknown>[] = [
			(shouldIndexText(path, size)
				? this.upsertSearchIndex(
						record.path,
						record.version,
						record.updated_at,
						typeof input.data === "string" ? input.data : textDecoder.decode(bytes),
					)
				: this.removeFromSearchIndex(path)
			)
				.then(() => {
					advanceSearchCatchupCleanSeq(this.db, record.seq - 1, record.seq);
				})
				.catch((err) => {
					lastSearchCatchupClean.delete(this.db);
					console.warn("Search index update skipped:", err);
				}),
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

		const settled = await Promise.all(
			rows.map(async (row) => {
				try {
					await this.bucket.resumeMultipartUpload(row.r2_key, row.upload_id).abort();
					return { uploadId: row.upload_id, removable: true };
				} catch (err) {
					const msg = err instanceof Error ? err.message : String(err);
					// Retain the tracking row on transient R2/network errors so a later GC pass retries abort();
					// remove it on NoSuchUpload / non-existent upload errors so dead rows do not linger forever.
					const transient = TRANSIENT_ABORT_ERROR_REGEX.test(msg);
					if (transient) {
						console.warn(`Transient error aborting stale multipart upload ${row.upload_id}:`, err);
					}
					return { uploadId: row.upload_id, removable: !transient };
				}
			}),
		);
		const removableIds = settled.filter((s) => s.removable).map((s) => s.uploadId);
		if (removableIds.length === 0) return 0;

		const placeholders = removableIds.map(() => "?").join(", ");
		await this.db
			.prepare(`DELETE FROM multipart_uploads WHERE upload_id IN (${placeholders})`)
			.bind(...removableIds)
			.run();
		r2UsageCaches.get(this.db)?.clear();
		return removableIds.length;
	}

	async hasPendingMultipartUpload(rawPath: string, uploadId: string): Promise<boolean> {
		await this.ensureSchema();
		const path = normalizeVaultPath(rawPath);
		if (!uploadId) return false;
		const row = await this.db
			.prepare(`SELECT 1 FROM multipart_uploads WHERE upload_id = ? AND path = ? LIMIT 1`)
			.bind(uploadId, path)
			.first();
		return Boolean(row);
	}

	async startMultipartUpload(input: {
		path: string;
		contentType?: string;
		baseVersion?: number;
		sha256?: string;
		size?: number;
		quotaCheck?: QuotaCheckOptions;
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

		if (input.quotaCheck) {
			await this.assertWithinR2Quota({ ...input.quotaCheck, incomingBytes: input.size });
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
		data: ArrayBuffer | Uint8Array;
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
		const uploaded = await upload.uploadPart(input.partNumber, input.data);
		adjustR2UsageCache(this.db, { uploadedBytes: input.data.byteLength });
		return uploaded;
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
		if (!Array.isArray(input.parts) || input.parts.length === 0 || input.parts.length > 10000) {
			throw new VaultPathError("parts must contain between 1 and 10000 uploaded parts");
		}
		const seenPartNumbers = new Set<number>();
		for (const p of input.parts) {
			if (
				!p ||
				!Number.isInteger(p.partNumber) ||
				p.partNumber < 1 ||
				p.partNumber > 10000 ||
				typeof p.etag !== "string" ||
				!p.etag
			) {
				throw new VaultPathError("Invalid part descriptor in 'parts'");
			}
			if (seenPartNumbers.has(p.partNumber)) {
				throw new VaultPathError(`Duplicate partNumber ${p.partNumber} in 'parts'`);
			}
			seenPartNumbers.add(p.partNumber);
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

		// Fail fast before completing & hashing up to 500 MB if start/complete digests already disagree.
		if (pending.expected_sha256 && sha256 !== pending.expected_sha256) {
			await upload.abort().catch(() => {});
			await cleanupUploadRow();
			throw new VaultPathError(`Uploaded multipart SHA-256 mismatch for ${path}`);
		}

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
		let completed: R2Object;
		try {
			completed = await upload.complete(sortedParts);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			if (/NoSuchUpload|not found|does not exist/i.test(msg)) {
				await cleanupUploadRow();
				throw new NotFoundError(`Multipart upload not found for ${path}`);
			}
			if (/InvalidPart|EntityTooSmall|InvalidArgument|part|etag/i.test(msg)) {
				throw new VaultPathError(`Failed to complete multipart upload for ${path}: ${msg}`);
			}
			throw err;
		}

		let committed = false;
		let record: FileRecord;
		let archived = false;
		let indexedTextContent: string | null = null;
		let disposition: "skip-oversize" | "skip-coalesce" | "atomic-objects" | "legacy" | null = null;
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

			let actualSha256: string;
			if (shouldIndexText(path, completed.size)) {
				const buf = new Uint8Array(await stagedObj.arrayBuffer());
				actualSha256 = await sha256Hex(buf);
				indexedTextContent = textDecoder.decode(buf);
			} else {
				const digestStream = new crypto.DigestStream("SHA-256");
				await stagedObj.body.pipeTo(digestStream);
				const digestBuf = await digestStream.digest;
				actualSha256 = Array.from(new Uint8Array(digestBuf))
					.map((b) => b.toString(16).padStart(2, "0"))
					.join("");
			}
			if (
				actualSha256 !== sha256 ||
				(pending.expected_sha256 && actualSha256 !== pending.expected_sha256)
			) {
				throw new VaultPathError(`Uploaded multipart SHA-256 mismatch for ${path}`);
			}

			disposition =
				existing && existing.deleted === 0
					? await this.planPreviousObjectDisposition(
							existing,
							"overwrite",
							input.updatedBy,
							completed.size,
						)
					: null;

			const writeOut = await this.recordFileWrite({
				path,
				sha256,
				size: completed.size,
				contentType,
				existing,
				updatedBy: input.updatedBy,
				r2Key: pending.r2_key,
				atomicArchiveReason: disposition === "atomic-objects" ? "overwrite" : undefined,
				uploadedBytesDelta: -completed.size,
			});
			record = writeOut.record;
			archived = writeOut.archivedAtomically;
			committed = true;
		} catch (err) {
			if (!committed) {
				await this.bucket.delete(pending.r2_key).catch(() => {});
			}
			await cleanupUploadRow();
			throw err;
		}

		await cleanupUploadRow();

		if (existing && existing.deleted === 0) {
			if (disposition === "skip-oversize" || disposition === "skip-coalesce") {
				await this.bucket.delete(resolveFileR2Key(existing)).catch(() => {});
				await this.cleanupOrphanDerivedCaches(
					existing.path,
					existing.sha256,
					existing.content_type,
				).catch(() => {});
			} else if (disposition === "legacy") {
				archived = await this.archivePreviousObject(existing, "overwrite", input.updatedBy, {
					nextSize: completed.size,
					deferPrune: true,
				}).catch((err) => {
					console.warn("Previous revision archive skipped after multipart commit:", err);
					return false;
				});
			}
		}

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
			(indexedTextContent !== null
				? this.upsertSearchIndex(record.path, record.version, record.updated_at, indexedTextContent)
				: this.removeFromSearchIndex(path)
			)
				.then(() => {
					advanceSearchCatchupCleanSeq(this.db, record.seq - 1, record.seq);
				})
				.catch((err) => {
					lastSearchCatchupClean.delete(this.db);
					console.warn("Search index update skipped after multipart commit:", err);
				}),
		];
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
		const disposition = await this.planPreviousObjectDisposition(
			existing,
			"delete",
			input.updatedBy,
		);
		const oldKey = resolveFileR2Key(existing);

		const stmts: D1PreparedStatement[] = [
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
		];
		if (disposition === "atomic-objects") {
			stmts.push(
				this.db
					.prepare(
						`INSERT INTO revisions (path, version, sha256, size, r2_key, reason, created_at, created_by)
						 SELECT ?, ?, ?, ?, ?, 'delete', ?, ?
						 WHERE changes() = 1`,
					)
					.bind(
						existing.path,
						existing.version,
						existing.sha256,
						existing.size,
						oldKey,
						now,
						input.updatedBy,
					),
			);
		}
		stmts.push(this.db.prepare(`SELECT * FROM files WHERE path = ?`).bind(path));

		const batchRes = await this.db.batch(stmts);
		const delRes = batchRes[0];
		const fetchRes = batchRes[batchRes.length - 1];

		const latest = (fetchRes.results?.[0] as FileRecord | undefined) ?? null;
		if ((delRes.meta.changes ?? 0) !== 1) {
			if (!latest || latest.deleted === 1) {
				return { meta: latest, alreadyDeleted: true };
			}
			throw new ConflictError(`Concurrent modification deleting ${path}`, latest);
		}

		let archived = disposition === "atomic-objects";
		adjustR2UsageCache(this.db, {
			filesBytes: -existing.size,
			revisionsBytes: archived ? existing.size : 0,
			objectCount: archived ? 0 : -1,
		});
		if (disposition === "skip-oversize") {
			await this.bucket.delete(oldKey).catch(() => {});
		} else if (disposition === "legacy") {
			archived = await this.archivePreviousObject(existing, "delete", input.updatedBy, {
				deferPrune: true,
			}).catch((err) => {
				console.warn("Previous revision archive skipped after delete:", err);
				return false;
			});
		}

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
			this.cleanupOrphanDerivedCaches(existing.path, existing.sha256, existing.content_type).catch(
				(err) => console.warn("Derived cache cleanup skipped:", err),
			),
		);
		const sideEffects: Promise<unknown>[] = [
			this.removeFromSearchIndex(path)
				.then(() => {
					if (updated) {
						advanceSearchCatchupCleanSeq(this.db, updated.seq - 1, updated.seq);
					}
				})
				.catch(() => {
					lastSearchCatchupClean.delete(this.db);
				}),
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
		quotaCheck?: QuotaCheckOptions;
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

		// Files > MAX_ARCHIVE_BYTES with immutable objects/* keys are never archived on move,
		// so reuse srcMeta.r2_key in-place (zero R2 copy, zero extra storage, exempt from 507).
		const canZeroCopy =
			srcMeta.size > MAX_ARCHIVE_BYTES && Boolean(srcMeta.r2_key?.startsWith("objects/"));
		if (!canZeroCopy && input.quotaCheck) {
			await this.assertWithinR2Quota({ ...input.quotaCheck, incomingBytes: srcMeta.size });
		}

		const [srcIndexed, destDisposition, srcDisposition] = await Promise.all([
			shouldIndexText(toPath, srcMeta.size)
				? this.db
						.prepare(`SELECT content FROM note_search_index WHERE path = ? AND version = ?`)
						.bind(fromPath, srcMeta.version)
						.first<{ content: string }>()
						.catch(() => null)
				: Promise.resolve(null),
			destExisting && destExisting.deleted === 0
				? this.planPreviousObjectDisposition(
						destExisting,
						"overwrite",
						input.updatedBy,
						srcMeta.size,
					)
				: Promise.resolve(null),
			canZeroCopy
				? Promise.resolve(null)
				: this.planPreviousObjectDisposition(srcMeta, "delete", input.updatedBy),
		]);

		const contentType = sanitizeContentType(srcMeta.content_type, toPath);
		const stagedToKey = canZeroCopy ? srcMeta.r2_key! : r2ObjectKey();
		if (!canZeroCopy) {
			await this.copyR2ObjectByKey(
				resolveFileR2Key(srcMeta),
				stagedToKey,
				fromPath,
				srcMeta.size,
				contentType,
			);
		}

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

		const stmts: D1PreparedStatement[] = [
			toWriteStmt,
			fromDelStmt,
			this.db.prepare(
				`UPDATE sync_meta SET value = value + 2 WHERE key = 'last_seq' AND changes() = 1`,
			),
		];
		const destAtomicArchived = Boolean(
			destExisting && destExisting.deleted === 0 && destDisposition === "atomic-objects",
		);
		const srcAtomicArchived = Boolean(!canZeroCopy && srcDisposition === "atomic-objects");
		if (destAtomicArchived && destExisting) {
			stmts.push(
				this.db
					.prepare(
						`INSERT INTO revisions (path, version, sha256, size, r2_key, reason, created_at, created_by)
						 SELECT ?, ?, ?, ?, ?, 'overwrite', ?, ?
						 WHERE EXISTS (
						   SELECT 1 FROM files
						   WHERE path = ? AND version = ? AND deleted = 0 AND r2_key = ?
						 )`,
					)
					.bind(
						destExisting.path,
						destExisting.version,
						destExisting.sha256,
						destExisting.size,
						resolveFileR2Key(destExisting),
						now,
						input.updatedBy,
						toPath,
						newDestVersion,
						stagedToKey,
					),
			);
		}
		if (srcAtomicArchived) {
			stmts.push(
				this.db
					.prepare(
						`INSERT INTO revisions (path, version, sha256, size, r2_key, reason, created_at, created_by)
						 SELECT ?, ?, ?, ?, ?, 'delete', ?, ?
						 WHERE EXISTS (
						   SELECT 1 FROM files
						   WHERE path = ? AND version = ? AND deleted = 1
						 )`,
					)
					.bind(
						srcMeta.path,
						srcMeta.version,
						srcMeta.sha256,
						srcMeta.size,
						resolveFileR2Key(srcMeta),
						now,
						input.updatedBy,
						fromPath,
						newFromVersion,
					),
			);
		}
		stmts.push(
			this.db.prepare(`SELECT * FROM files WHERE path = ?`).bind(fromPath),
			this.db.prepare(`SELECT * FROM files WHERE path = ?`).bind(toPath),
		);

		let toRecord: FileRecord | null = null;
		let fromRecord: FileRecord | null = null;
		try {
			const batchRes = await this.db.batch(stmts);
			const toRes = batchRes[0];
			const fromRes = batchRes[1];
			const fetchFromRes = batchRes[batchRes.length - 2];
			const fetchToRes = batchRes[batchRes.length - 1];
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
			if (!canZeroCopy) {
				await this.bucket.delete(stagedToKey).catch(() => {});
			}
			throw err;
		}

		const hadActiveDest = Boolean(destExisting && destExisting.deleted === 0);
		const overwrittenDestBytes = hadActiveDest && destExisting ? destExisting.size : 0;
		const atomicRevBytes =
			(destAtomicArchived && destExisting ? destExisting.size : 0) +
			(srcAtomicArchived ? srcMeta.size : 0);
		const atomicRevCount = (destAtomicArchived ? 1 : 0) + (srcAtomicArchived ? 1 : 0);
		adjustR2UsageCache(this.db, {
			filesBytes: -overwrittenDestBytes,
			revisionsBytes: atomicRevBytes,
			objectCount: (hadActiveDest ? -1 : 0) + atomicRevCount,
		});

		if (isAgentsInstructionPath(fromPath) || isAgentsInstructionPath(toRecord.path)) {
			agentsMdCache.delete(this.db);
		}

		const sideEffects: Promise<unknown>[] = [
			this.notifyHub({
				seq: toRecord.seq,
				path: toRecord.path,
				action: "move",
				actor: input.updatedBy,
			}),
		];

		if (destExisting && destExisting.deleted === 0) {
			if (destDisposition === "atomic-objects") {
				sideEffects.push(
					this.pruneOldRevisions(destExisting.path).catch((err) =>
						console.warn("Destination revision prune skipped after move:", err),
					),
				);
			} else if (destDisposition === "skip-oversize" || destDisposition === "skip-coalesce") {
				sideEffects.push(
					this.bucket
						.delete(resolveFileR2Key(destExisting))
						.catch(() => {})
						.then(() =>
							this.cleanupOrphanDerivedCaches(
								destExisting.path,
								destExisting.sha256,
								destExisting.content_type,
							).catch(() => {}),
						),
				);
			} else if (destDisposition === "legacy") {
				sideEffects.push(
					this.archivePreviousObject(destExisting, "overwrite", input.updatedBy, {
						nextSize: srcMeta.size,
					}).catch((err) => {
						console.warn("Destination revision archive skipped after move:", err);
						return false;
					}),
				);
			}
		}

		if (!canZeroCopy) {
			if (srcDisposition === "atomic-objects") {
				sideEffects.push(
					this.pruneOldRevisions(srcMeta.path).catch((err) =>
						console.warn("Source revision prune skipped after move:", err),
					),
				);
			} else if (srcDisposition === "skip-oversize") {
				sideEffects.push(
					this.bucket
						.delete(resolveFileR2Key(srcMeta))
						.catch(() => {})
						.then(() =>
							this.cleanupOrphanDerivedCaches(
								srcMeta.path,
								srcMeta.sha256,
								srcMeta.content_type,
							).catch(() => {}),
						),
				);
			} else if (srcDisposition === "legacy") {
				sideEffects.push(
					this.archivePreviousObject(srcMeta, "delete", input.updatedBy).catch((err) => {
						console.warn("Source revision archive skipped after move:", err);
						return false;
					}),
				);
			}
		}

		const needsBackfill = shouldIndexText(toPath, toRecord.size) && !srcIndexed;
		const indexUpdate = (async () => {
			await this.removeFromSearchIndex(fromPath);
			if (srcIndexed && shouldIndexText(toPath, toRecord.size)) {
				await this.upsertSearchIndex(
					toRecord.path,
					toRecord.version,
					toRecord.updated_at,
					srcIndexed.content,
				);
			} else {
				await this.removeFromSearchIndex(toRecord.path);
			}
		})()
			.then(() => {
				if (needsBackfill) {
					lastSearchCatchupClean.delete(this.db);
				} else {
					advanceSearchCatchupCleanSeq(this.db, toRecord!.seq - 2, toRecord!.seq);
				}
			})
			.catch(() => {
				lastSearchCatchupClean.delete(this.db);
			});
		sideEffects.push(indexUpdate);

		await Promise.all(sideEffects);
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
		const safeFilter = protectedSqlFilter();
		const [seqRes, aggRes, recentRes, pathsRes] = await this.db.batch([
			this.db.prepare(`SELECT value FROM sync_meta WHERE key = 'last_seq'`),
			this.db.prepare(
				`SELECT
				   COUNT(*) AS total_files,
				   COALESCE(SUM(size), 0) AS total_bytes,
				   COALESCE(SUM(CASE WHEN lower(path) LIKE '%.md' THEN 1 ELSE 0 END), 0) AS md_files,
				   COALESCE(SUM(CASE WHEN lower(path) LIKE '%.pdf' THEN 1 ELSE 0 END), 0) AS pdf_files,
				   COALESCE(SUM(CASE
				     WHEN lower(path) LIKE '%.png'
				       OR lower(path) LIKE '%.jpg'
				       OR lower(path) LIKE '%.jpeg'
				       OR lower(path) LIKE '%.gif'
				       OR lower(path) LIKE '%.webp'
				     THEN 1 ELSE 0 END), 0) AS img_files
				 FROM files
				 WHERE deleted = 0 AND ${safeFilter}`,
			),
			this.db.prepare(
				`SELECT path, version, size, updated_at, updated_by
				 FROM files
				 WHERE deleted = 0 AND ${safeFilter}
				 ORDER BY updated_at DESC, path ASC
				 LIMIT 20`,
			),
			this.db.prepare(
				`SELECT path, size
				 FROM files
				 WHERE deleted = 0 AND ${safeFilter}
				 ORDER BY path ASC
				 LIMIT 10000`,
			),
		]);

		const latestSeq = (seqRes.results?.[0] as { value: number } | undefined)?.value ?? 0;
		const agg = aggRes.results?.[0] as
			| {
					total_files: number;
					total_bytes: number;
					md_files: number;
					pdf_files: number;
					img_files: number;
			  }
			| undefined;

		let totalFiles = Number(agg?.total_files ?? 0);
		let totalBytes = Number(agg?.total_bytes ?? 0);
		let markdownFiles = Number(agg?.md_files ?? 0);
		let pdfFiles = Number(agg?.pdf_files ?? 0);
		let imageFiles = Number(agg?.img_files ?? 0);

		const folderCounts = new Map<string, number>();
		const pathRows = (pathsRes.results as Array<{ path: string; size: number }> | undefined) ?? [];
		for (const file of pathRows) {
			if (isMcpProtectedPath(file.path)) {
				// Adjust SQL aggregates if any Windows 8.3 short alias (e.g. OBSIDI~1) bypassed SQL filters.
				totalFiles = Math.max(0, totalFiles - 1);
				totalBytes = Math.max(0, totalBytes - file.size);
				if (file.path.toLowerCase().endsWith(".md")) {
					markdownFiles = Math.max(0, markdownFiles - 1);
				} else if (isPdfPath(file.path)) {
					pdfFiles = Math.max(0, pdfFiles - 1);
				} else if (isImagePath(file.path)) {
					imageFiles = Math.max(0, imageFiles - 1);
				}
				continue;
			}
			const slashIdx = file.path.lastIndexOf("/");
			const folder = slashIdx > 0 ? file.path.slice(0, slashIdx) : "/";
			folderCounts.set(folder, (folderCounts.get(folder) ?? 0) + 1);
		}

		const folders = [...folderCounts.entries()]
			.map(([folder, count]) => ({ folder, count }))
			.sort((a, b) => b.count - a.count || a.folder.localeCompare(b.folder));

		const recentRows =
			(recentRes.results as
				| Array<{
						path: string;
						version: number;
						size: number;
						updated_at: number;
						updated_by: string;
				  }>
				| undefined) ?? [];
		const recentFiles = recentRows
			.filter((f) => !isMcpProtectedPath(f.path))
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
			totalFiles,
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
			contentType: obj.httpMetadata?.contentType || guessContentType(path),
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

		// Single-file exact grep mode: check D1 search index first, fall back to direct R2 read so >512 KB notes also work.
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
			let text: string;
			if (indexed && indexed.version === meta.version) {
				text = indexed.content;
			} else {
				if (meta.size > MAX_SEARCH_SINGLE_FILE_BYTES) {
					throw new VaultPathError(
						`Note "${meta.path}" (${(meta.size / (1024 * 1024)).toFixed(2)} MB) exceeds max text read limit (${(MAX_SEARCH_SINGLE_FILE_BYTES / (1024 * 1024)).toFixed(0)} MB).`,
					);
				}
				const obj = await this.bucket.get(resolveFileR2Key(meta));
				if (!obj) {
					throw new NotFoundError(`Object missing in R2 for: ${meta.path}`);
				}
				if (obj.size > MAX_SEARCH_SINGLE_FILE_BYTES) {
					await obj.body?.cancel().catch(() => {});
					throw new VaultPathError(
						`Note "${meta.path}" (${(obj.size / (1024 * 1024)).toFixed(2)} MB) exceeds max text read limit (${(MAX_SEARCH_SINGLE_FILE_BYTES / (1024 * 1024)).toFixed(0)} MB).`,
					);
				}
				text = await obj.text();
			}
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
		const protectedFilterF = protectedSqlFilter("f");
		const pathSql = normalizedPrefix
			? `SELECT f.path, f.version, f.updated_at
			   FROM files f
			   LEFT JOIN note_search_index i ON i.path = f.path
			   WHERE f.deleted = 0
			     AND ${protectedFilterF}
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
			     AND ${protectedFilterF}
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

		const scanIndexedRows = async (
			whereSql: string,
			bindings: Array<string | number>,
			maxRowsToInspect: number,
			onRow: (row: {
				path: string;
				version: number;
				updated_at: number;
				content: string;
			}) => boolean,
		) => {
			const prefixClause = normalizedPrefix ? `AND (f.path = ? OR f.path LIKE ? ESCAPE '\\')` : "";
			let inspected = 0;
			let scannedBytes = 0;
			let offset = 0;

			while (inspected < maxRowsToInspect && scannedBytes < MAX_SEARCH_SCAN_BYTES) {
				const pageSize = Math.min(MAX_SEARCH_QUERY_PAGE_ROWS, maxRowsToInspect - inspected);
				const sql = `
					SELECT f.path, f.version, f.updated_at, i.content
					FROM note_search_index i
					JOIN files f ON f.path = i.path
					WHERE f.deleted = 0
					  AND ${protectedFilterF}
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
					inspected++;
					scannedBytes += row.content.length;
					if (!onRow(row)) return;
					if (scannedBytes >= MAX_SEARCH_SCAN_BYTES) return;
				}
				if (page.length < pageSize) break;
				offset += page.length;
			}
		};

		// 2. Exact phrase content matches in D1 SQLite index (zero R2 reads, streamed page-by-page).
		await scanIndexedRows(
			`instr(COALESCE(i.content_lower, lower(i.content)), ?) > 0`,
			[qLower],
			maxResults * 2,
			(row) => {
				if (matchedPaths.has(row.path) || isMcpProtectedPath(row.path)) return true;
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
				return results.length < maxResults;
			},
		);
		if (results.length >= maxResults) return results;

		// 3. Multi-term AND matching across path + content without SQLite string concatenation.
		if (terms.length > 1 && results.length < maxResults) {
			const sqlTerms = terms.slice(0, 6);
			const extraTerms = terms.slice(6);
			const andClause = sqlTerms
				.map(
					() =>
						`(instr(COALESCE(i.path_lower, lower(i.path)), ?) > 0 OR instr(COALESCE(i.content_lower, lower(i.content)), ?) > 0)`,
				)
				.join(" AND ");
			const andBinds: string[] = [];
			for (const term of sqlTerms) {
				andBinds.push(term, term);
			}
			await scanIndexedRows(andClause, andBinds, maxResults * 3, (row) => {
				if (matchedPaths.has(row.path) || isMcpProtectedPath(row.path)) return true;
				const pathLower = row.path.toLowerCase();
				if (extraTerms.length > 0) {
					const contentLower = row.content.toLowerCase();
					if (!extraTerms.every((t) => pathLower.includes(t) || contentLower.includes(t))) {
						return true;
					}
				}
				const allInPath = terms.every((t) => pathLower.includes(t));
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
				return results.length < maxResults;
			});
		}

		return results;
	}

	private async getQuotaPolicy(): Promise<{ stopPercent: number; storedQuotaGb: number | null }> {
		const now = Date.now();
		const cached = r2PolicyCaches.get(this.db);
		if (cached && cached.expiresAt > now) {
			return { stopPercent: cached.stopPercent, storedQuotaGb: cached.storedQuotaGb };
		}
		await this.ensureSchema();
		const res = await this.db
			.prepare(
				`SELECT key, value FROM sync_meta WHERE key IN ('r2_quota_stop_percent', 'r2_quota_bytes')`,
			)
			.all<{ key: string; value: number }>();
		let stopPercent = 95;
		let storedQuotaGb: number | null = null;
		for (const row of res.results ?? []) {
			if (row.key === "r2_quota_stop_percent" && Number.isFinite(row.value)) {
				stopPercent = Math.max(0, Math.min(100, Math.round(row.value)));
			} else if (row.key === "r2_quota_bytes" && Number.isFinite(row.value) && row.value > 0) {
				storedQuotaGb = Math.round((row.value / BYTES_PER_GB) * 100) / 100;
			}
		}
		r2PolicyCaches.set(this.db, {
			expiresAt: now + R2_POLICY_CACHE_TTL_MS,
			stopPercent,
			storedQuotaGb,
		});
		return { stopPercent, storedQuotaGb };
	}

	async getR2Usage(options: {
		accountId?: string;
		apiToken?: string;
		quotaGb?: string | number;
		forceRefresh?: boolean;
	}): Promise<R2UsageReport> {
		await this.ensureSchema();
		if (options.forceRefresh) {
			await this.cleanupStaleMultipartUploads().catch((err) => {
				console.warn("Stale multipart upload cleanup on usage refresh skipped:", err);
			});
		}
		const now = Date.now();
		const accountId = options.accountId?.trim() || "";
		const apiToken = options.apiToken?.trim() || "";
		const { storedQuotaGb } = await this.getQuotaPolicy();
		const effectiveQuotaGb = storedQuotaGb ?? options.quotaGb;
		const quotaBytes = resolveR2QuotaBytes(effectiveQuotaGb);
		const quotaGb = Math.round((quotaBytes / BYTES_PER_GB) * 100) / 100;
		const cacheKey = `${accountId}:${apiToken ? "cf" : "d1"}:${quotaBytes}`;
		const dbCache = getR2UsageCacheMap(this.db);

		if (!options.forceRefresh) {
			const hit = dbCache.get(cacheKey);
			if (hit && hit.expiresAt > now) {
				return { ...hit.report, cached: true };
			}
		}

		const inFlightMap = getR2UsageInFlightMap(this.db);
		if (!options.forceRefresh) {
			const existingPromise = inFlightMap.get(cacheKey);
			if (existingPromise) {
				return existingPromise;
			}
		}

		const computePromise = (async (): Promise<R2UsageReport> => {
			const d1SumsPromise = this.db.batch([
				this.db.prepare(
					`SELECT COALESCE(SUM(size), 0) AS bytes, COUNT(*) AS cnt FROM files WHERE deleted = 0`,
				),
				this.db.prepare(`SELECT COALESCE(SUM(size), 0) AS bytes, COUNT(*) AS cnt FROM revisions`),
			]);

			const cfMetricsPromise: Promise<{
				ok: boolean;
				publishedBytes?: number;
				uploadedBytes?: number;
				objectCount?: number;
				apiError?: string;
			} | null> =
				apiToken && accountId
					? (async () => {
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
									return { ok: false, apiError: `Cloudflare API HTTP ${res.status}` };
								}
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
									return { ok: false, apiError: "Cloudflare R2 metrics API error" };
								}
								const std = payload.result.standard;
								const ia = payload.result.infrequentAccess;
								const publishedBytes =
									Number(std?.published?.payloadSize ?? 0) +
									Number(ia?.published?.payloadSize ?? 0);
								const uploadedBytes =
									Number(std?.uploaded?.payloadSize ?? 0) + Number(ia?.uploaded?.payloadSize ?? 0);
								const objectCount =
									Number(std?.published?.objects ?? 0) +
									Number(std?.uploaded?.objects ?? 0) +
									Number(ia?.published?.objects ?? 0) +
									Number(ia?.uploaded?.objects ?? 0);
								return { ok: true, publishedBytes, uploadedBytes, objectCount };
							} catch (err) {
								console.warn("Cloudflare R2 metrics request failed:", err);
								return { ok: false, apiError: "Cloudflare R2 metrics request failed" };
							}
						})()
					: Promise.resolve(null);

			const [[filesRes, revisionsRes], cfMetrics] = await Promise.all([
				d1SumsPromise,
				cfMetricsPromise,
			]);

			const filesRow = filesRes.results?.[0] as { bytes: number; cnt: number } | undefined;
			const revisionsRow = revisionsRes.results?.[0] as { bytes: number; cnt: number } | undefined;
			const filesBytes = Number(filesRow?.bytes ?? 0);
			const filesCount = Number(filesRow?.cnt ?? 0);
			const revisionsBytes = Number(revisionsRow?.bytes ?? 0);
			const revisionsCount = Number(revisionsRow?.cnt ?? 0);

			const toPercent = (bytes: number) => Math.round((bytes / quotaBytes) * 10_000) / 100;
			const checkedAt = Date.now();

			if (cfMetrics?.ok) {
				const publishedBytes = cfMetrics.publishedBytes ?? 0;
				const uploadedBytes = cfMetrics.uploadedBytes ?? 0;
				const usedBytes = publishedBytes + uploadedBytes;
				const report: R2UsageReport = {
					source: "cloudflare-api",
					usedBytes,
					freeQuotaBytes: quotaBytes,
					quotaGb,
					usedPercent: toPercent(usedBytes),
					objectCount: cfMetrics.objectCount ?? 0,
					publishedBytes,
					uploadedBytes,
					filesBytes,
					revisionsBytes,
					cached: false,
					checkedAt,
				};
				setR2UsageCache(this.db, cacheKey, checkedAt + R2_USAGE_CACHE_TTL_MS, report);
				return report;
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
				checkedAt,
				...(cfMetrics?.apiError ? { apiError: cfMetrics.apiError } : {}),
			};
			setR2UsageCache(this.db, cacheKey, checkedAt + R2_USAGE_CACHE_TTL_MS, estimateReport);
			return estimateReport;
		})();

		if (!options.forceRefresh) {
			inFlightMap.set(cacheKey, computePromise);
			try {
				return await computePromise;
			} finally {
				if (inFlightMap.get(cacheKey) === computePromise) {
					inFlightMap.delete(cacheKey);
				}
			}
		}
		return computePromise;
	}

	async getQuotaStopPercent(): Promise<number> {
		const { stopPercent } = await this.getQuotaPolicy();
		return stopPercent;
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
		const cached = r2PolicyCaches.get(this.db);
		if (cached) {
			cached.stopPercent = normalized;
			cached.expiresAt = Date.now() + R2_POLICY_CACHE_TTL_MS;
		}
		return normalized;
	}

	async getStoredQuotaGb(): Promise<number | null> {
		const { storedQuotaGb } = await this.getQuotaPolicy();
		return storedQuotaGb;
	}

	async setStoredQuotaGb(quotaGb: number | null): Promise<number | null> {
		await this.ensureSchema();
		let saved: number | null;
		if (quotaGb === null || !Number.isFinite(quotaGb) || quotaGb <= 0) {
			await this.db.prepare(`DELETE FROM sync_meta WHERE key = 'r2_quota_bytes'`).run();
			saved = null;
		} else {
			const clamped = Math.max(MIN_R2_QUOTA_GB, Math.min(MAX_R2_QUOTA_GB, quotaGb));
			const bytes = Math.round(clamped * BYTES_PER_GB);
			await this.db
				.prepare(`INSERT OR REPLACE INTO sync_meta (key, value) VALUES ('r2_quota_bytes', ?)`)
				.bind(bytes)
				.run();
			saved = Math.round((bytes / BYTES_PER_GB) * 100) / 100;
		}
		const cached = r2PolicyCaches.get(this.db);
		if (cached) {
			cached.storedQuotaGb = saved;
			cached.expiresAt = Date.now() + R2_POLICY_CACHE_TTL_MS;
		}
		r2UsageCaches.get(this.db)?.clear();
		return saved;
	}

	async assertWithinR2Quota(options: {
		accountId?: string;
		apiToken?: string;
		quotaGb?: string | number;
		incomingBytes?: number;
	}): Promise<void> {
		const { stopPercent } = await this.getQuotaPolicy();
		if (stopPercent <= 0) return;
		const extraBytes =
			typeof options.incomingBytes === "number" &&
			Number.isFinite(options.incomingBytes) &&
			options.incomingBytes > 0
				? options.incomingBytes
				: 0;
		const checkOverLimit = (usage: R2UsageReport) => {
			const projectedPercent =
				Math.round(((usage.usedBytes + extraBytes) / usage.freeQuotaBytes) * 10_000) / 100;
			return {
				exceeded: usage.usedPercent >= stopPercent || projectedPercent >= stopPercent,
				projectedPercent,
			};
		};

		let usage = await this.getR2Usage({
			accountId: options.accountId,
			apiToken: options.apiToken,
			quotaGb: options.quotaGb,
			forceRefresh: false,
		});
		let check = checkOverLimit(usage);

		// Break potential 507 deadlock caused by stale uncommitted multipart parts before rejecting.
		if (check.exceeded) {
			const cleaned = await this.cleanupStaleMultipartUploads().catch(() => 0);
			if (cleaned > 0) {
				usage = await this.getR2Usage({
					accountId: options.accountId,
					apiToken: options.apiToken,
					quotaGb: options.quotaGb,
					forceRefresh: true,
				});
				check = checkOverLimit(usage);
			}
		}

		if (check.exceeded) {
			const quotaGb = usage.freeQuotaBytes / BYTES_PER_GB;
			const quotaLabel = Number.isInteger(quotaGb) ? String(quotaGb) : quotaGb.toFixed(1);
			const effectivePercent = Math.max(usage.usedPercent, check.projectedPercent);
			throw new QuotaExceededError(
				`R2 storage usage (${effectivePercent.toFixed(1)}%) reached protection limit (${stopPercent}%) of ${quotaLabel} GB. Write blocked to avoid overage; delete unused files, raise R2_QUOTA_GB, or adjust quotaStopPercent in Obsidian settings.`,
			);
		}
	}

	async listFilePaths(prefix?: string, limit = 5000): Promise<string[]> {
		await this.ensureSchema();
		const safeLimit = Math.max(1, Math.min(limit, MAX_LIST_QUERY_LIMIT));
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
				.bind(normalizedPrefix, prefixLike, safeLimit)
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
			.bind(safeLimit)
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
			if (row && row.size <= MAX_AGENTS_MD_BYTES) {
				const obj = await this.bucket.get(resolveFileR2Key(row));
				if (obj) {
					if (obj.size <= MAX_AGENTS_MD_BYTES) {
						const trimmed = (await obj.text()).trim();
						if (trimmed) {
							content = trimmed;
						}
					} else {
						await obj.body?.cancel().catch(() => {});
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
		const safeLimit = Math.max(1, Math.min(limit, MAX_LIST_QUERY_LIMIT));
		const normalizedPrefix = cleanOptionalPrefix(prefix);
		if (normalizedPrefix) {
			const prefixLike = `${normalizedPrefix.replace(/[%_\\]/g, "\\$&")}/%`;
			const rows = await this.db
				.prepare(
					`SELECT path, size, updated_at
					 FROM files
					 WHERE deleted = 0 AND (path = ? OR path LIKE ? ESCAPE '\\')
					 ORDER BY path ASC
					 LIMIT ?`,
				)
				.bind(normalizedPrefix, prefixLike, safeLimit)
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
			.bind(safeLimit)
			.all<{ path: string; size: number; updated_at: number }>();
		return rows.results ?? [];
	}
}
