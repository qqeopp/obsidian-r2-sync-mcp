export interface FileRecord {
	path: string;
	sha256: string;
	size: number;
	content_type: string;
	version: number;
	seq: number;
	deleted: number;
	updated_at: number;
	updated_by: string;
	r2_key?: string | null;
}

export interface RevisionRecord {
	id: number;
	path: string;
	version: number;
	sha256: string;
	size: number;
	r2_key: string;
	reason: string;
	created_at: number;
	created_by: string;
}

export class VaultPathError extends Error {
	readonly status = 400;
	constructor(message: string) {
		super(message);
		this.name = "VaultPathError";
	}
}

export class ConflictError extends Error {
	readonly status = 409;
	readonly current: FileRecord | null;
	constructor(message: string, current: FileRecord | null) {
		super(message);
		this.name = "ConflictError";
		this.current = current;
	}
}

export class NotFoundError extends Error {
	readonly status = 404;
	constructor(message: string) {
		super(message);
		this.name = "NotFoundError";
	}
}

export class QuotaExceededError extends Error {
	readonly status = 507;
	constructor(message: string) {
		super(message);
		this.name = "QuotaExceededError";
	}
}

const PROTECTED_DIR_NAMES = new Set([".obsidian", ".trash", "_versions"]);
const PROTECTED_SHORT_ALIAS_REGEX = /^(?:obsidi|trash|_versi)~\d+$/i;

export function hasControlChar(value: string): boolean {
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if ((code >= 0x00 && code <= 0x1f) || (code >= 0x7f && code <= 0x9f)) {
			return true;
		}
	}
	return false;
}

export function hasNonAsciiOrControl(value: string): boolean {
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code < 0x20 || code > 0x7e) {
			return true;
		}
	}
	return false;
}

export function sanitizeDeviceId(raw: string | undefined | null): string {
	if (!raw) return "obsidian-client";
	let cleaned = "";
	for (const ch of raw) {
		const code = ch.codePointAt(0) ?? 0;
		if ((code >= 0x00 && code <= 0x1f) || (code >= 0x7f && code <= 0x9f)) {
			continue;
		}
		cleaned += code <= 0x7e ? ch : encodeURIComponent(ch);
	}
	const trimmed = cleaned.trim();
	return (trimmed || "obsidian-client").slice(0, 128);
}

export function normalizeVaultPath(rawPath: string): string {
	const cleaned = rawPath
		.normalize("NFC")
		.replace(/\\/g, "/")
		.replace(/^\/+/, "")
		.replace(/\/+$/, "");
	if (!cleaned) {
		throw new VaultPathError("Path must not be empty");
	}
	if (new TextEncoder().encode(cleaned).byteLength > 512) {
		throw new VaultPathError("Path exceeds 512 bytes");
	}
	if (hasControlChar(cleaned)) {
		throw new VaultPathError("Path contains control characters");
	}
	const segments = cleaned.split("/");
	for (const seg of segments) {
		if (!seg || seg === "." || seg === ".." || seg.includes(":")) {
			throw new VaultPathError(`Invalid path segment in "${rawPath}"`);
		}
		if (/[.\s]$/.test(seg)) {
			throw new VaultPathError(`Invalid trailing dot or whitespace in path segment "${rawPath}"`);
		}
	}
	return segments.join("/");
}

/**
 * Paths reserved by Obsidian internals or vault backups that AI MCP tools
 * must not read, overwrite, or delete. Checked case-insensitively across all
 * segments with NFC, trailing dot/space, and Windows 8.3 alias guards.
 */
export function isMcpProtectedPath(normalizedPath: string): boolean {
	const lower = normalizedPath
		.normalize("NFC")
		.replace(/\\/g, "/")
		.replace(/^\/+|\/+$/g, "")
		.toLowerCase();
	if (!lower) return false;
	for (const rawSeg of lower.split("/")) {
		const seg = rawSeg.replace(/[.\s]+$/, "");
		if (PROTECTED_DIR_NAMES.has(seg) || PROTECTED_SHORT_ALIAS_REGEX.test(seg)) {
			return true;
		}
	}
	return false;
}

export function isAgentsInstructionPath(rawPath: string): boolean {
	const cleaned = rawPath
		.normalize("NFC")
		.replace(/\\/g, "/")
		.replace(/^\/+|\/+$/g, "")
		.toLowerCase();
	if (!cleaned || cleaned.includes("/")) return false;
	return cleaned.replace(/[.\s]+$/, "") === "agents.md";
}

export const MAX_ARCHIVE_BYTES = 25 * 1024 * 1024;
export const MAX_MULTIPART_FILE_BYTES = 500 * 1024 * 1024;
export const MULTIPART_PART_SIZE_BYTES = 10 * 1024 * 1024;
export const MAX_MULTIPART_PART_BYTES = 25 * 1024 * 1024;

export function isImagePath(path: string): boolean {
	const lower = path.toLowerCase();
	return (
		lower.endsWith(".png") ||
		lower.endsWith(".jpg") ||
		lower.endsWith(".jpeg") ||
		lower.endsWith(".gif") ||
		lower.endsWith(".webp")
	);
}

export function isPdfPath(path: string): boolean {
	return path.toLowerCase().endsWith(".pdf");
}

const OFFICE_DOC_EXTENSIONS = [".docx", ".xlsx", ".xlsm", ".xlsb", ".xls", ".odt", ".ods"] as const;

export function isOfficeDocPath(path: string): boolean {
	const lower = path.toLowerCase();
	return OFFICE_DOC_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

export function isTextNotePath(path: string): boolean {
	const lower = path.toLowerCase();
	return (
		lower.endsWith(".md") ||
		lower.endsWith(".txt") ||
		lower.endsWith(".canvas") ||
		lower.endsWith(".json") ||
		lower.endsWith(".css") ||
		lower.endsWith(".yaml") ||
		lower.endsWith(".yml")
	);
}

export function guessContentType(path: string): string {
	const lower = path.toLowerCase();
	if (lower.endsWith(".md")) return "text/markdown; charset=utf-8";
	if (lower.endsWith(".txt")) return "text/plain; charset=utf-8";
	if (lower.endsWith(".json") || lower.endsWith(".canvas"))
		return "application/json; charset=utf-8";
	if (lower.endsWith(".css")) return "text/css; charset=utf-8";
	if (lower.endsWith(".png")) return "image/png";
	if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
	if (lower.endsWith(".gif")) return "image/gif";
	if (lower.endsWith(".webp")) return "image/webp";
	if (lower.endsWith(".svg")) return "image/svg+xml";
	if (lower.endsWith(".pdf")) return "application/pdf";
	if (lower.endsWith(".docx"))
		return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
	if (lower.endsWith(".xlsx"))
		return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
	if (lower.endsWith(".xlsm")) return "application/vnd.ms-excel.sheet.macroEnabled.12";
	if (lower.endsWith(".xlsb")) return "application/vnd.ms-excel.sheet.binary.macroEnabled.12";
	if (lower.endsWith(".xls")) return "application/vnd.ms-excel";
	if (lower.endsWith(".odt")) return "application/vnd.oasis.opendocument.text";
	if (lower.endsWith(".ods")) return "application/vnd.oasis.opendocument.spreadsheet";
	return "application/octet-stream";
}

const UNSAFE_SERVE_MIME_TYPES = new Set([
	"text/html",
	"application/xhtml+xml",
	"image/svg+xml",
	"text/javascript",
	"application/javascript",
	"application/ecmascript",
	"text/ecmascript",
	"text/xml",
	"application/xml",
]);

export function sanitizeContentType(rawContentType: string | undefined, path: string): string {
	const fallback = guessContentType(path);
	const candidate =
		rawContentType && !hasNonAsciiOrControl(rawContentType) ? rawContentType.trim() : "";
	const chosen = candidate || fallback;
	const baseMime = chosen.split(";")[0]?.trim().toLowerCase() ?? "";
	if (!baseMime || !baseMime.includes("/") || UNSAFE_SERVE_MIME_TYPES.has(baseMime)) {
		if (baseMime === "text/html" || baseMime === "application/xhtml+xml") {
			return "text/plain; charset=utf-8";
		}
		const fallbackBase = fallback.split(";")[0]?.trim().toLowerCase() ?? "";
		if (!UNSAFE_SERVE_MIME_TYPES.has(fallbackBase)) {
			return fallback;
		}
		return "application/octet-stream";
	}
	return chosen;
}
