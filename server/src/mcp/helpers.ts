import { truncateUtf16Safe } from "../vault/pdf.ts";
import {
	ConflictError,
	isAgentsInstructionPath,
	isImagePath,
	isMcpProtectedPath,
	isOfficeDocPath,
	isPdfPath,
	isTextNotePath,
	normalizeVaultPath,
	NotFoundError,
	QuotaExceededError,
	VaultPathError,
} from "../vault/types.ts";

export const MAX_MCP_IMAGE_BYTES = 6 * 1024 * 1024;
export const MAX_MCP_TEXT_READ_BYTES = 10 * 1024 * 1024;
export const MAX_MCP_TEXT_WRITE_BYTES = 5 * 1024 * 1024;
export const MAX_MCP_BATCH_TOTAL_BYTES = 12 * 1024 * 1024;
export const MCP_BATCH_CONCURRENCY = 3;
export const MAX_PDF_AI_CONVERT_BYTES = 10 * 1024 * 1024;
export const MAX_PDF_DIRECT_EXTRACT_BYTES = 16 * 1024 * 1024;
export const MAX_PDF_RANGE_EXTRACT_BYTES = 50 * 1024 * 1024;
export const LARGE_PDF_LOCK_THRESHOLD_BYTES = 4 * 1024 * 1024;
export const PDF_FULL_CACHE_SKIP_THRESHOLD_BYTES = 8 * 1024 * 1024;
export const MAX_PDF_FULL_CACHE_PAGES = 100;
export const MAX_EXTRACTED_MARKDOWN_BYTES = 5 * 1024 * 1024;
export const MAX_EXTRACTED_MARKDOWN_CHARS = 5 * 1024 * 1024;
export const PDF_PARSE_TIMEOUT_MS = 25_000;
export const PDF_ABORT_CLEANUP_GRACE_MS = 1_500;
export const PDF_LOCK_WAIT_TIMEOUT_MS = 15_000;
export const MAX_PDF_LOCK_QUEUE = 4;
export const AI_CONVERT_TIMEOUT_MS = 28_000;
export const MIN_CACHEABLE_EXTRACTED_CHARS = 20;
export const MAX_AGENTS_MD_CHARS = 8000;
export const DEFAULT_VAULT_TIMEZONE = "Asia/Shanghai";

export const textEncoder = new TextEncoder();

export function getUtf8ByteLength(value: string): number {
	return textEncoder.encode(value).byteLength;
}

let largePdfLockTail: Promise<void> = Promise.resolve();
let largePdfLockPending = 0;

export async function withLargePdfLock<T>(
	enabled: boolean,
	task: () => Promise<T>,
	options?: { waitTimeoutMs?: number; maxQueue?: number },
): Promise<T> {
	if (!enabled) return task();
	const maxQueue = options?.maxQueue ?? MAX_PDF_LOCK_QUEUE;
	if (largePdfLockPending >= maxQueue) {
		throw new VaultPathError(
			"Server is busy processing other large PDF extractions; please retry shortly.",
		);
	}
	const waitTimeoutMs = options?.waitTimeoutMs ?? PDF_LOCK_WAIT_TIMEOUT_MS;
	const prev = largePdfLockTail;
	let release!: () => void;
	largePdfLockTail = new Promise<void>((resolve) => {
		release = resolve;
	});
	largePdfLockPending++;

	let timedOut = false;
	let waitTimer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			prev,
			new Promise<never>((_, reject) => {
				waitTimer = setTimeout(() => {
					timedOut = true;
					reject(
						new AiTimeoutError(
							`Timed out waiting for PDF extraction slot after ${Math.round(waitTimeoutMs / 1000)}s`,
						),
					);
				}, waitTimeoutMs);
			}),
		]);
	} catch (err) {
		if (waitTimer !== undefined) {
			clearTimeout(waitTimer);
		}
		largePdfLockPending = Math.max(0, largePdfLockPending - 1);
		if (timedOut) {
			// When our predecessor finishes, release our slot immediately without running task().
			void prev.finally(() => {
				release();
			});
		} else {
			release();
		}
		throw err;
	}
	if (waitTimer !== undefined) {
		clearTimeout(waitTimer);
	}

	try {
		return await task();
	} finally {
		largePdfLockPending = Math.max(0, largePdfLockPending - 1);
		release();
	}
}

export class AiTimeoutError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "AiTimeoutError";
	}
}

export async function withTimeout<T>(
	promise: Promise<T>,
	timeoutMs: number,
	label: string,
): Promise<T> {
	// Prevent unhandled rejections if the underlying promise rejects after timeout settles.
	promise.catch(() => {});
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => {
					reject(new AiTimeoutError(`${label} timed out after ${Math.round(timeoutMs / 1000)}s`));
				}, timeoutMs);
			}),
		]);
	} finally {
		if (timer !== undefined) {
			clearTimeout(timer);
		}
	}
}

export async function withAbortableTimeout<T>(
	task: (signal: AbortSignal) => Promise<T>,
	timeoutMs: number,
	label: string,
): Promise<T> {
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	let graceTimer: ReturnType<typeof setTimeout> | undefined;
	const timeoutErr = new AiTimeoutError(
		`${label} timed out after ${Math.round(timeoutMs / 1000)}s`,
	);
	const taskPromise = task(controller.signal);
	// Suppress unhandled rejection if timeout settles while cleanup is still finishing
	taskPromise.catch(() => {});
	try {
		return await Promise.race([
			taskPromise,
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => {
					controller.abort(timeoutErr);
					// Wait briefly for loadingTask.destroy() / transport.abort() cleanup before releasing the lock
					const gracePromise = new Promise<void>((resolve) => {
						graceTimer = setTimeout(resolve, PDF_ABORT_CLEANUP_GRACE_MS);
					});
					void Promise.race([taskPromise.catch(() => {}), gracePromise]).finally(() => {
						if (graceTimer !== undefined) {
							clearTimeout(graceTimer);
							graceTimer = undefined;
						}
						reject(timeoutErr);
					});
				}, timeoutMs);
			}),
		]);
	} finally {
		if (timer !== undefined) {
			clearTimeout(timer);
		}
		if (graceTimer !== undefined) {
			clearTimeout(graceTimer);
		}
	}
}

export function classifyAiConversionError(
	err: unknown,
	path: string,
	sizeMb: string,
	kind: "PDF" | "Document",
): string {
	if (err instanceof AiTimeoutError) {
		return `${kind} "${path}" (${sizeMb} MB) extraction timed out on the edge. Split the file into smaller parts or convert it locally.`;
	}
	const msg = err instanceof Error ? err.message : String(err);
	if (/password|encrypt|protected/i.test(msg)) {
		return `${kind} "${path}" appears to be password-protected or encrypted and cannot be extracted.`;
	}
	if (/size|too large|limit|413|payload/i.test(msg)) {
		return `${kind} "${path}" (${sizeMb} MB) exceeds the Workers AI conversion limit (max 10 MB). Split it into smaller files.`;
	}
	if (/corrupt|invalid|malformed|unsupported/i.test(msg)) {
		return `${kind} "${path}" (${sizeMb} MB) could not be parsed (unsupported or corrupted format).`;
	}
	return `Failed to extract text from ${kind === "PDF" ? "PDF" : "document"} "${path}" (${sizeMb} MB).`;
}

export function classifyPdfExtractionError(err: unknown, path: string, sizeMb: string): string {
	if (err instanceof AiTimeoutError) {
		return `PDF "${path}" (${sizeMb} MB) extraction timed out on the edge. Try a narrower page range (startPage/endPage) or split the PDF into smaller parts.`;
	}
	const msg = err instanceof Error ? err.message : String(err);
	if (/password|encrypt|protected/i.test(msg)) {
		return `PDF "${path}" appears to be password-protected or encrypted and cannot be extracted.`;
	}
	if (/corrupt|invalid|malformed|unsupported|xref/i.test(msg)) {
		return `PDF "${path}" (${sizeMb} MB) could not be parsed (unsupported or corrupted PDF format).`;
	}
	if (/range|budget|mismatch/i.test(msg)) {
		return `PDF "${path}" (${sizeMb} MB) could not be streamed cleanly on the edge. Retry with a narrower page range (startPage/endPage).`;
	}
	return `Failed to extract text from PDF "${path}" (${sizeMb} MB).`;
}

const MAX_CACHED_DATE_FORMATTERS = 32;
const localTimestampFormatters = new Map<string, Intl.DateTimeFormat>();
const shortDateFormatters = new Map<string, Intl.DateTimeFormat>();

function getOrCreateFormatter(
	cache: Map<string, Intl.DateTimeFormat>,
	timeZone: string,
	options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat | null {
	const cached = cache.get(timeZone);
	if (cached) return cached;
	try {
		const fmt = new Intl.DateTimeFormat("sv-SE", { timeZone, ...options });
		if (cache.size >= MAX_CACHED_DATE_FORMATTERS) {
			const oldestKey = cache.keys().next().value;
			if (oldestKey !== undefined) cache.delete(oldestKey);
		}
		cache.set(timeZone, fmt);
		return fmt;
	} catch {
		return null;
	}
}

export function formatLocalTimestamp(epochMs: number, timeZone: string): string {
	const fmt = getOrCreateFormatter(localTimestampFormatters, timeZone, {
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		second: "2-digit",
		hour12: false,
	});
	if (!fmt) {
		return new Date(epochMs).toISOString();
	}
	try {
		return `${fmt.format(new Date(epochMs))} (${timeZone})`;
	} catch {
		return new Date(epochMs).toISOString();
	}
}

export function formatShortDate(epochMs: number, timeZone: string): string {
	const fmt = getOrCreateFormatter(shortDateFormatters, timeZone, {
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	});
	if (!fmt) {
		return new Date(epochMs).toISOString().slice(0, 10);
	}
	try {
		return fmt.format(new Date(epochMs));
	} catch {
		return new Date(epochMs).toISOString().slice(0, 10);
	}
}

export function binaryHintForPath(path: string): string | undefined {
	if (isImagePath(path)) return "Use read_image to view this image directly.";
	if (isPdfPath(path)) return "Use read_pdf to extract text/pages from this PDF.";
	if (isOfficeDocPath(path))
		return "Use read_note to extract readable Markdown from this Office document.";
	return undefined;
}

export function mcpText(text: string, isError = false) {
	return {
		content: [{ type: "text" as const, text }],
		...(isError ? { isError: true } : {}),
	};
}

export function mcpJson(data: unknown) {
	return mcpText(JSON.stringify(data));
}

export function mcpJsonWithNote(data: unknown, note?: string) {
	if (!note) return mcpJson(data);
	return {
		content: [
			{ type: "text" as const, text: JSON.stringify(data) },
			{ type: "text" as const, text: note },
		],
	};
}

export interface NoteSliceResult {
	content: string;
	truncated: boolean;
	totalLines?: number;
	totalChars: number;
	startLine?: number;
	endLine?: number;
	outOfRange?: boolean;
	hint?: string;
}

export function sliceNoteLines(
	raw: string,
	options?: { startLine?: number; endLine?: number; maxChars?: number },
): NoteSliceResult {
	const totalChars = raw.length;
	const startLine = options?.startLine;
	const endLine = options?.endLine;
	const maxChars = options?.maxChars;

	// Fast path: avoid splitting multi-megabyte notes when line slicing is not requested.
	if (startLine === undefined && endLine === undefined) {
		if (maxChars !== undefined && raw.length > maxChars) {
			const clipped = truncateUtf16Safe(raw, maxChars);
			return {
				content: clipped,
				truncated: true,
				totalChars,
				hint: `Content truncated at maxChars=${maxChars} of ${totalChars} chars. Use startLine/endLine or increase maxChars to read more.`,
			};
		}
		return {
			content: raw,
			truncated: false,
			totalChars,
		};
	}

	if (startLine !== undefined && endLine !== undefined && endLine < startLine) {
		throw new VaultPathError(
			`endLine (${endLine}) must be greater than or equal to startLine (${startLine}).`,
		);
	}

	const lines = raw.split(/\r?\n/);
	const totalLines = lines.length;
	const start = startLine !== undefined ? Math.max(1, startLine) : 1;

	if (start > totalLines) {
		return {
			content: "",
			truncated: false,
			totalLines,
			totalChars,
			startLine: start,
			endLine: totalLines,
			outOfRange: true,
			hint: `startLine (${start}) exceeds totalLines (${totalLines}).`,
		};
	}

	const end = endLine !== undefined ? Math.min(totalLines, endLine) : totalLines;
	let sliced = lines.slice(start - 1, end).join("\n");
	let truncated = start > 1 || end < totalLines;
	let hint: string | undefined;

	if (maxChars !== undefined && sliced.length > maxChars) {
		sliced = truncateUtf16Safe(sliced, maxChars);
		truncated = true;
		hint = `Showing lines ${start}-${end} of ${totalLines} (truncated at maxChars=${maxChars}). Narrow endLine or increase maxChars to continue.`;
	} else if (end < totalLines) {
		const nextLine = Math.min(totalLines, end + 1);
		hint = `Showing lines ${start}-${end} of ${totalLines}. Call read_note with startLine=${nextLine} to continue.`;
	}

	return {
		content: sliced,
		truncated,
		totalLines,
		totalChars,
		startLine: start,
		endLine: end,
		...(hint ? { hint } : {}),
	};
}

export function classifySafeToolError(
	err: unknown,
	fallback = "Failed to process request",
): string {
	if (
		err instanceof VaultPathError ||
		err instanceof NotFoundError ||
		err instanceof ConflictError ||
		err instanceof QuotaExceededError ||
		err instanceof AiTimeoutError
	) {
		return err.message;
	}
	return fallback;
}

export function formatError(err: unknown): ReturnType<typeof mcpText> {
	if (err instanceof ConflictError) {
		return mcpText(
			`Conflict error: ${err.message}. Current server version is ${err.current?.version ?? 0} (sha256=${err.current?.sha256 ?? "none"}, updatedBy=${err.current?.updated_by ?? "unknown"}). Re-read the note before retrying.`,
			true,
		);
	}
	if (
		err instanceof VaultPathError ||
		err instanceof NotFoundError ||
		err instanceof QuotaExceededError ||
		err instanceof AiTimeoutError
	) {
		return mcpText(err.message, true);
	}
	console.error("MCP tool internal error:", err);
	return mcpText("Internal server error while processing request.", true);
}

export function assertReadablePath(rawPath: string): string {
	const normalized = normalizeVaultPath(rawPath);
	if (isMcpProtectedPath(normalized)) {
		throw new VaultPathError(`Access denied for protected system path: ${normalized}`);
	}
	return normalized;
}

export function assertWritablePath(rawPath: string): string {
	const normalized = normalizeVaultPath(rawPath);
	if (isMcpProtectedPath(normalized)) {
		throw new VaultPathError(`Refusing to modify protected system path: ${normalized}`);
	}
	if (isAgentsInstructionPath(normalized)) {
		throw new VaultPathError(
			"Refusing to modify read-only AGENTS.md via MCP; edit AGENTS.md directly in Obsidian.",
		);
	}
	return normalized;
}

export function assertWritableTextPath(rawPath: string): string {
	const normalized = assertWritablePath(rawPath);
	if (!isTextNotePath(normalized)) {
		throw new VaultPathError(
			`Refusing text write/edit on non-text file "${normalized}". Supported text extensions: .md, .txt, .canvas, .json, .css, .yaml, .yml.`,
		);
	}
	return normalized;
}

export function assertWritableMarkdownPath(rawPath: string): string {
	const normalized = assertWritableTextPath(rawPath);
	if (!normalized.toLowerCase().endsWith(".md")) {
		throw new VaultPathError(
			`Refusing to update YAML frontmatter on non-Markdown file "${normalized}"; only .md notes support YAML frontmatter.`,
		);
	}
	return normalized;
}

export function assertTextWriteSize(content: string, label = "Note content"): number {
	const bytes = getUtf8ByteLength(content);
	if (bytes > MAX_MCP_TEXT_WRITE_BYTES) {
		const sizeMb = (bytes / (1024 * 1024)).toFixed(2);
		const limitMb = (MAX_MCP_TEXT_WRITE_BYTES / (1024 * 1024)).toFixed(0);
		throw new VaultPathError(
			`${label} (${sizeMb} MB) exceeds the MCP text write limit (max ${limitMb} MB).`,
		);
	}
	return bytes;
}

const READ_ONLY_TOOL_ANNOTATIONS = {
	readOnlyHint: true,
	destructiveHint: false,
	idempotentHint: true,
	openWorldHint: false,
} as const;

export function readOnlyToolMeta(title: string) {
	return {
		title,
		annotations: {
			title,
			...READ_ONLY_TOOL_ANNOTATIONS,
		},
	};
}

export function writeToolMeta(
	title: string,
	options: { destructive: boolean; idempotent: boolean },
) {
	return {
		title,
		annotations: {
			title,
			readOnlyHint: false,
			destructiveHint: options.destructive,
			idempotentHint: options.idempotent,
			openWorldHint: false,
		},
	};
}

export function buildQuotaEnv(env: Env): {
	accountId?: string;
	apiToken?: string;
	quotaGb?: string;
} {
	const envRecord = env as unknown as Record<string, string | undefined>;
	return {
		accountId: envRecord.CF_ACCOUNT_ID,
		apiToken: envRecord.CF_API_TOKEN,
		quotaGb: envRecord.R2_QUOTA_GB,
	};
}
