import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler, getMcpAuthContext } from "agents/mcp/server";
import { z } from "zod";
import { mergeFrontmatter, prependAfterFrontmatter } from "../vault/frontmatter.ts";
import {
	arrayBufferToBase64,
	formatPdfDocumentMarkdown,
	inspectAndExtractOrSearchPdf,
	parsePdfMarkdown,
	sanitizeExtractedText,
	searchPdfPages,
	slicePdfPages,
	truncateUtf16Safe,
} from "../vault/pdf.ts";
import { VaultService } from "../vault/service.ts";
import {
	ConflictError,
	type FileRecord,
	guessContentType,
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

const MAX_MCP_IMAGE_BYTES = 6 * 1024 * 1024;
const MAX_MCP_TEXT_READ_BYTES = 10 * 1024 * 1024;
const MAX_MCP_TEXT_WRITE_BYTES = 5 * 1024 * 1024;
const MAX_MCP_BATCH_TOTAL_BYTES = 12 * 1024 * 1024;
const MCP_BATCH_CONCURRENCY = 3;
const MAX_PDF_AI_CONVERT_BYTES = 10 * 1024 * 1024;
const MAX_PDF_DIRECT_EXTRACT_BYTES = 22 * 1024 * 1024;
const MAX_PDF_RANGE_EXTRACT_BYTES = 50 * 1024 * 1024;
const LARGE_PDF_LOCK_THRESHOLD_BYTES = 8 * 1024 * 1024;
const MAX_PDF_FULL_CACHE_PAGES = 100;
const PDF_PARSE_TIMEOUT_MS = 25_000;
const PDF_ABORT_CLEANUP_GRACE_MS = 1_500;
const AI_CONVERT_TIMEOUT_MS = 28_000;
const MIN_CACHEABLE_EXTRACTED_CHARS = 20;
const MAX_AGENTS_MD_CHARS = 8000;
const DEFAULT_VAULT_TIMEZONE = "Asia/Shanghai";

let largePdfLockTail: Promise<void> = Promise.resolve();

async function withLargePdfLock<T>(enabled: boolean, task: () => Promise<T>): Promise<T> {
	if (!enabled) return task();
	const prev = largePdfLockTail;
	let release!: () => void;
	largePdfLockTail = new Promise<void>((resolve) => {
		release = resolve;
	});
	await prev;
	try {
		return await task();
	} finally {
		release();
	}
}

const textEncoder = new TextEncoder();

class AiTimeoutError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "AiTimeoutError";
	}
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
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

async function withAbortableTimeout<T>(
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

function classifyAiConversionError(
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

async function isInitializeMcpRequest(request: Request): Promise<boolean> {
	if (request.method !== "POST") return false;
	const methodHeader = request.headers.get("mcp-method")?.trim();
	if (methodHeader) {
		return methodHeader === "initialize";
	}
	const contentLength = Number(request.headers.get("content-length") || "0");
	if (Number.isFinite(contentLength) && contentLength > 16384) {
		return false;
	}
	try {
		const text = await request.clone().text();
		if (text.length > 16384) return false;
		const parsed = JSON.parse(text) as unknown;
		if (Array.isArray(parsed)) {
			return parsed.some(
				(item) =>
					typeof item === "object" &&
					item !== null &&
					(item as { method?: unknown }).method === "initialize",
			);
		}
		return (
			typeof parsed === "object" &&
			parsed !== null &&
			(parsed as { method?: unknown }).method === "initialize"
		);
	} catch {
		return false;
	}
}

function formatLocalTimestamp(epochMs: number, timeZone: string): string {
	try {
		const formatted = new Intl.DateTimeFormat("sv-SE", {
			timeZone,
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
			second: "2-digit",
			hour12: false,
		}).format(new Date(epochMs));
		return `${formatted} (${timeZone})`;
	} catch {
		return new Date(epochMs).toISOString();
	}
}

async function readAgentsMarkdown(vault: VaultService): Promise<string | null> {
	return vault.getAgentsMarkdown();
}

async function buildMcpInstructions(
	vault: VaultService,
	timeZone: string,
	canWrite: boolean,
): Promise<string> {
	const header = `Obsidian vault (timezone: ${timeZone}, ${canWrite ? "read/write" : "read-only"}). Paths are vault-relative (e.g. "Daily/2026-11-20.md"); .obsidian/, .trash/, _versions/ are protected.`;
	const custom = await readAgentsMarkdown(vault);
	if (!custom) {
		return `${header}\nNo AGENTS.md workflow guide found in the vault.`;
	}

	const clipped =
		custom.length > MAX_AGENTS_MD_CHARS
			? `${truncateUtf16Safe(custom, MAX_AGENTS_MD_CHARS)}\n\n[Truncated at ${MAX_AGENTS_MD_CHARS} chars; call read_note("AGENTS.md") for full rules.]`
			: custom;
	return `${header}\n\n# Vault Rules (AGENTS.md)\n${clipped}`;
}

function binaryHintForPath(path: string): string | undefined {
	if (isImagePath(path)) return "Use read_image to view this image directly.";
	if (isPdfPath(path)) return "Use read_pdf to extract text/pages from this PDF.";
	if (isOfficeDocPath(path))
		return "Use read_note to extract readable Markdown from this Office document.";
	return undefined;
}

const ATTACHMENT_DIR_NAME_REGEX =
	/^(attachments?|assets?|images?|imgs?|media|files|pictures|photos|uploads?)$/i;

function formatCompactBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
	if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
	return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatShortDate(epochMs: number, timeZone: string): string {
	try {
		return new Intl.DateTimeFormat("sv-SE", {
			timeZone,
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
		}).format(new Date(epochMs));
	} catch {
		return new Date(epochMs).toISOString().slice(0, 10);
	}
}

interface VaultTreeFile {
	name: string;
	size: number;
	updatedAt: number;
	isText: boolean;
}

interface VaultTreeDir {
	name: string;
	dirs: Map<string, VaultTreeDir>;
	files: VaultTreeFile[];
	totalFiles: number;
	totalBytes: number;
}

function renderVaultTree(
	entries: Array<{ path: string; size: number; updated_at: number }>,
	options: {
		prefix?: string;
		maxDepth?: number;
		collapseAttachments: boolean;
		timeZone: string;
	},
): string {
	const visible = entries.filter((e) => !isMcpProtectedPath(e.path));
	if (visible.length === 0) {
		return options.prefix
			? `Vault Tree (${options.prefix}): empty (0 files)`
			: "Vault Tree: empty (0 files)";
	}

	const root: VaultTreeDir = {
		name: "",
		dirs: new Map(),
		files: [],
		totalFiles: 0,
		totalBytes: 0,
	};
	let totalFolders = 0;

	for (const entry of visible) {
		const parts = entry.path.split("/");
		const fileName = parts.pop()!;
		let cur = root;
		cur.totalFiles++;
		cur.totalBytes += entry.size;
		for (const seg of parts) {
			let child = cur.dirs.get(seg);
			if (!child) {
				child = {
					name: seg,
					dirs: new Map(),
					files: [],
					totalFiles: 0,
					totalBytes: 0,
				};
				cur.dirs.set(seg, child);
				totalFolders++;
			}
			cur = child;
			cur.totalFiles++;
			cur.totalBytes += entry.size;
		}
		cur.files.push({
			name: fileName,
			size: entry.size,
			updatedAt: entry.updated_at,
			isText: isTextNotePath(entry.path),
		});
	}

	const formatFileLine = (f: VaultTreeFile) => {
		const date = formatShortDate(f.updatedAt, options.timeZone);
		if (!f.isText || f.size >= 100 * 1024) {
			return `${f.name} (${date}, ${formatCompactBytes(f.size)})`;
		}
		return `${f.name} (${date})`;
	};

	const isAttachmentLeafDir = (dir: VaultTreeDir): boolean => {
		if (dir.dirs.size > 0 || dir.files.length === 0) return false;
		if (ATTACHMENT_DIR_NAME_REGEX.test(dir.name)) return true;
		const nonTextCount = dir.files.filter((f) => !f.isText).length;
		return dir.files.length >= 8 && nonTextCount / dir.files.length >= 0.8;
	};

	const lines: string[] = [
		`Vault Tree (${visible.length} ${visible.length === 1 ? "file" : "files"}, ${totalFolders} ${totalFolders === 1 ? "folder" : "folders"}, tz=${options.timeZone}):`,
	];

	const walk = (dir: VaultTreeDir, depth: number) => {
		const indent = "  ".repeat(depth);
		const childDirs = [...dir.dirs.values()].sort((a, b) => a.name.localeCompare(b.name));
		for (const child of childDirs) {
			if (options.maxDepth !== undefined && depth + 1 >= options.maxDepth) {
				const collapsedSuffix =
					options.collapseAttachments && isAttachmentLeafDir(child) ? " — collapsed" : "";
				lines.push(
					`${indent}${child.name}/ [${child.totalFiles} ${child.totalFiles === 1 ? "file" : "files"}, ${formatCompactBytes(child.totalBytes)}${collapsedSuffix}]`,
				);
				continue;
			}

			if (options.collapseAttachments && isAttachmentLeafDir(child)) {
				const textFiles = child.files.filter((f) => f.isText);
				const nonTextFiles = child.files.filter((f) => !f.isText);
				if (textFiles.length === 0) {
					lines.push(
						`${indent}${child.name}/ [${child.files.length} ${child.files.length === 1 ? "file" : "files"}, ${formatCompactBytes(child.totalBytes)} — collapsed]`,
					);
					continue;
				}
				lines.push(`${indent}${child.name}/`);
				for (const tf of textFiles.sort((a, b) => a.name.localeCompare(b.name))) {
					lines.push(`${indent}  ${formatFileLine(tf)}`);
				}
				if (nonTextFiles.length > 0) {
					const nonTextBytes = nonTextFiles.reduce((sum, f) => sum + f.size, 0);
					lines.push(
						`${indent}  [${nonTextFiles.length} non-text ${nonTextFiles.length === 1 ? "file" : "files"}, ${formatCompactBytes(nonTextBytes)} — collapsed]`,
					);
				}
				continue;
			}

			lines.push(`${indent}${child.name}/`);
			walk(child, depth + 1);
		}

		const files = [...dir.files].sort((a, b) => a.name.localeCompare(b.name));
		for (const f of files) {
			lines.push(`${indent}${formatFileLine(f)}`);
		}
	};

	walk(root, 0);
	return lines.join("\n");
}

async function readOfficeDocMarkdown(
	vault: VaultService,
	env: Env,
	meta: FileRecord,
): Promise<{ markdown: string; cached: boolean }> {
	const existing = await vault.getCachedDocMarkdown(meta.sha256);
	if (existing !== null && existing.trim().length > 0) {
		return { markdown: sanitizeExtractedText(existing), cached: true };
	}
	const sizeMb = (meta.size / (1024 * 1024)).toFixed(1);
	if (meta.size > MAX_PDF_AI_CONVERT_BYTES) {
		throw new VaultPathError(
			`Document "${meta.path}" (${sizeMb} MB) exceeds the edge conversion limit (max 10 MB).`,
		);
	}
	if (!env.AI) {
		throw new VaultPathError("Workers AI binding is not configured on this server.");
	}
	const { object } = await vault.readFile(meta.path);
	const bytes = await object.arrayBuffer();
	const basename = meta.path.slice(meta.path.lastIndexOf("/") + 1);
	const mimeType =
		meta.content_type && meta.content_type !== "application/octet-stream"
			? meta.content_type
			: guessContentType(meta.path);
	let markdown: string;
	try {
		const converted = await withTimeout(
			env.AI.toMarkdown({
				name: basename,
				blob: new Blob([bytes], { type: mimeType }),
			}),
			AI_CONVERT_TIMEOUT_MS,
			`Office document conversion (${meta.path})`,
		);
		if (converted.format === "error") {
			console.warn(`Office document conversion failed for ${meta.path}:`, converted.error);
			throw new VaultPathError(
				classifyAiConversionError(converted.error, meta.path, sizeMb, "Document"),
			);
		}
		if (typeof converted.data !== "string") {
			console.warn(`Office document conversion returned non-string payload for ${meta.path}`);
			throw new VaultPathError(`Failed to extract text from "${meta.path}" (${sizeMb} MB).`);
		}
		markdown = sanitizeExtractedText(converted.data);
	} catch (err) {
		if (err instanceof VaultPathError) throw err;
		console.warn(`Office document conversion error for ${meta.path}:`, err);
		throw new VaultPathError(classifyAiConversionError(err, meta.path, sizeMb, "Document"));
	}
	if (markdown.replace(/\s+/g, "").length >= MIN_CACHEABLE_EXTRACTED_CHARS) {
		await vault
			.putCachedDocMarkdown(meta.sha256, markdown)
			.catch((cacheErr) => console.warn("Doc Markdown cache write failed:", cacheErr));
	}
	return { markdown, cached: false };
}

export type McpAuthProps = {
	userId: string;
	scope?: string[];
	authMethod?: string;
};

function mcpText(text: string, isError = false) {
	return {
		content: [{ type: "text" as const, text }],
		...(isError ? { isError: true } : {}),
	};
}

function mcpJson(data: unknown) {
	return mcpText(JSON.stringify(data));
}

interface NoteSliceResult {
	content: string;
	truncated: boolean;
	totalLines: number;
	totalChars: number;
	startLine?: number;
	endLine?: number;
	hint?: string;
}

function sliceNoteLines(raw: string, startLine?: number, endLine?: number): NoteSliceResult {
	const totalChars = raw.length;
	const lines = raw.split(/\r?\n/);
	const totalLines = lines.length;
	if (startLine === undefined && endLine === undefined) {
		return {
			content: raw,
			truncated: false,
			totalLines,
			totalChars,
		};
	}

	const start = startLine !== undefined ? Math.max(1, startLine) : 1;
	const end = endLine !== undefined ? Math.min(totalLines, Math.max(start, endLine)) : totalLines;
	const sliced = start <= totalLines ? lines.slice(start - 1, end).join("\n") : "";
	const actualEndLine = start <= totalLines ? end : totalLines;
	const truncated = (start > 1 && start <= totalLines) || actualEndLine < totalLines;
	const nextLine = Math.min(totalLines, actualEndLine + 1);

	return {
		content: sliced,
		truncated,
		totalLines,
		totalChars,
		startLine: start,
		endLine: actualEndLine,
		...(truncated && actualEndLine < totalLines
			? {
					hint: `Showing lines ${start}-${actualEndLine} of ${totalLines}. Call read_note with startLine=${nextLine} to continue.`,
				}
			: {}),
	};
}

function formatError(err: unknown): ReturnType<typeof mcpText> {
	if (err instanceof ConflictError) {
		return mcpText(
			`Conflict error: ${err.message}. Current server version is ${err.current?.version ?? 0} (sha256=${err.current?.sha256 ?? "none"}, updatedBy=${err.current?.updated_by ?? "unknown"}). Re-read the note before retrying.`,
			true,
		);
	}
	if (
		err instanceof VaultPathError ||
		err instanceof NotFoundError ||
		err instanceof QuotaExceededError
	) {
		return mcpText(err.message, true);
	}
	console.error("MCP tool internal error:", err);
	return mcpText("Internal server error while processing request.", true);
}

function assertReadablePath(rawPath: string): string {
	const normalized = normalizeVaultPath(rawPath);
	if (isMcpProtectedPath(normalized)) {
		throw new VaultPathError(`Access denied for protected system path: ${normalized}`);
	}
	return normalized;
}

function assertWritablePath(rawPath: string): string {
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

function assertWritableTextPath(rawPath: string): string {
	const normalized = assertWritablePath(rawPath);
	if (!isTextNotePath(normalized)) {
		throw new VaultPathError(
			`Refusing text write/edit on non-text file "${normalized}". Supported text extensions: .md, .txt, .canvas, .json, .css, .yaml, .yml.`,
		);
	}
	return normalized;
}

function assertTextWriteSize(content: string, label = "Note content"): number {
	const bytes = textEncoder.encode(content).byteLength;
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

function readOnlyToolMeta(title: string) {
	return {
		title,
		annotations: {
			title,
			...READ_ONLY_TOOL_ANNOTATIONS,
		},
	};
}

function writeToolMeta(title: string, options: { destructive: boolean; idempotent: boolean }) {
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

export function createVaultMcpHandler(env: Env, props: McpAuthProps) {
	const scopes = props.scope ?? [];
	const canWrite = scopes.includes("mcp:write");
	const canRead = scopes.includes("mcp:read") || canWrite;
	const vaultTimezone = env.VAULT_TIMEZONE?.trim() || DEFAULT_VAULT_TIMEZONE;

	function buildServerFactory(includeInstructions: boolean) {
		return async function createServer() {
			const vault = new VaultService(env);
			const instructions = includeInstructions
				? await buildMcpInstructions(vault, vaultTimezone, canWrite)
				: undefined;

			const server = new McpServer(
				{
					name: "obsidian-cloud-sync",
					version: "0.3.0",
				},
				instructions !== undefined ? { instructions } : undefined,
			);

			const authProps = (getMcpAuthContext()?.props as McpAuthProps | undefined) ?? props;
			const actor = `mcp:${authProps.userId || "owner"}`;
			const envRecord = env as unknown as Record<string, string | undefined>;
			const quotaEnv = {
				accountId: envRecord.CF_ACCOUNT_ID,
				apiToken: envRecord.CF_API_TOKEN,
				quotaGb: envRecord.R2_QUOTA_GB,
			};
			const assertWritableWithQuota = async (
				rawPath: string,
				options?: { incomingBytes?: number; requireText?: boolean },
			): Promise<string> => {
				const safe =
					options?.requireText === false
						? assertWritablePath(rawPath)
						: assertWritableTextPath(rawPath);
				await vault.assertWithinR2Quota({
					...quotaEnv,
					...(options?.incomingBytes !== undefined ? { incomingBytes: options.incomingBytes } : {}),
				});
				return safe;
			};

			if (canRead) {
				server.registerTool(
					"get_vault_stats",
					{
						...readOnlyToolMeta("Get Vault Statistics"),
						description:
							"Get vault file/type counts, total size, folders, and 10 most recently modified files.",
						inputSchema: z.object({}),
					},
					async () => {
						try {
							const stats = await vault.getVaultStats();
							return mcpText(
								JSON.stringify({
									...stats,
									timezone: vaultTimezone,
									recentFiles: stats.recentFiles.map((f) => ({
										...f,
										updatedAt: new Date(f.updatedAt).toISOString(),
										updatedAtLocal: formatLocalTimestamp(f.updatedAt, vaultTimezone),
									})),
								}),
							);
						} catch (err) {
							return formatError(err);
						}
					},
				);

				server.registerTool(
					"list_folders",
					{
						...readOnlyToolMeta("List Folders"),
						description: "List folders with file counts.",
						inputSchema: z.object({
							prefix: z.string().optional().describe("Folder prefix filter"),
						}),
					},
					async ({ prefix }) => {
						try {
							const paths = await vault.listFilePaths(prefix, 5000);
							const counts = new Map<string, number>();
							for (const path of paths) {
								if (isMcpProtectedPath(path)) continue;
								const slashIdx = path.lastIndexOf("/");
								const folder = slashIdx > 0 ? path.slice(0, slashIdx) : "/";
								counts.set(folder, (counts.get(folder) ?? 0) + 1);
							}
							const folders = [...counts.entries()]
								.map(([folder, count]) => ({ folder, count }))
								.sort((a, b) => a.folder.localeCompare(b.folder));
							return mcpJson(folders);
						} catch (err) {
							return formatError(err);
						}
					},
				);

				server.registerTool(
					"get_vault_tree",
					{
						...readOnlyToolMeta("Get Vault Tree"),
						description:
							"Preferred first tool to inspect vault structure and folders. Returns a compact indented tree with modification dates (collapses attachment folders by default).",
						inputSchema: z.object({
							prefix: z.string().optional().describe("Folder prefix filter"),
							maxDepth: z
								.number()
								.int()
								.min(1)
								.max(10)
								.optional()
								.describe("Max folder depth to expand"),
							collapseAttachments: z
								.boolean()
								.optional()
								.describe("Collapse attachment folders (default true)"),
						}),
					},
					async ({ prefix, maxDepth, collapseAttachments }) => {
						try {
							const cleanPrefix = prefix
								? prefix.trim().replace(/^[/\\]+|[/\\]+$/g, "")
								: undefined;
							const normalizedPrefix = cleanPrefix ? normalizeVaultPath(cleanPrefix) : undefined;
							const entries = await vault.listTreeEntries(normalizedPrefix, 5000);
							return mcpText(
								renderVaultTree(entries, {
									prefix: normalizedPrefix,
									maxDepth,
									collapseAttachments: collapseAttachments ?? true,
									timeZone: vaultTimezone,
								}),
							);
						} catch (err) {
							return formatError(err);
						}
					},
				);

				server.registerTool(
					"list_notes",
					{
						...readOnlyToolMeta("List Notes"),
						description:
							"List vault files when filtering by prefix/extension, checking versions, or sorting by updatedAt; prefer get_vault_tree for overall structure.",
						inputSchema: z.object({
							prefix: z.string().optional().describe("Folder prefix filter"),
							excludePrefixes: z
								.array(z.string())
								.max(20)
								.optional()
								.describe("Prefixes to exclude, e.g. ['attachments/']"),
							extension: z
								.string()
								.optional()
								.describe("Extension filter, e.g. '.md', '.pdf', '.docx'"),
							sortBy: z
								.enum(["updatedAt", "path"])
								.optional()
								.describe("'updatedAt' (default, newest first) or 'path'"),
							limit: z
								.number()
								.int()
								.min(1)
								.max(1000)
								.optional()
								.describe("Max results (default 300)"),
						}),
					},
					async ({ prefix, excludePrefixes, extension, sortBy, limit }) => {
						try {
							const files = await vault.listFiles({
								prefix,
								excludePrefixes,
								extension,
								includeDeleted: false,
								excludeProtected: true,
								sortBy: sortBy ?? "updatedAt",
								limit: limit ?? 300,
							});
							const visible = files.filter((f) => !isMcpProtectedPath(f.path));
							return mcpJson(
								visible.map((f) => ({
									path: f.path,
									version: f.version,
									size: f.size,
									updatedAt: new Date(f.updated_at).toISOString(),
									updatedBy: f.updated_by,
								})),
							);
						} catch (err) {
							return formatError(err);
						}
					},
				);

				server.registerTool(
					"search_notes",
					{
						...readOnlyToolMeta("Search Notes"),
						description:
							"Search notes by path or content, returning 1-based line numbers and context hunks for targeted read_note calls.",
						inputSchema: z.object({
							query: z.string().min(1),
							path: z.string().min(1).optional().describe("Single note path to search within"),
							prefix: z.string().optional().describe("Folder prefix when `path` is omitted"),
							contextLines: z
								.number()
								.int()
								.min(0)
								.max(10)
								.optional()
								.describe("Context lines around matches (default 2)"),
							maxMatchesPerFile: z
								.number()
								.int()
								.min(1)
								.max(50)
								.optional()
								.describe("Max hunks per file (default 5 vault, 20 single-file)"),
							limit: z.number().int().min(1).max(50).optional().describe("Max files (default 20)"),
						}),
					},
					async ({ query, path, prefix, contextLines, maxMatchesPerFile, limit }) => {
						try {
							const safeSinglePath = path ? assertReadablePath(path) : undefined;
							const matches = await vault.searchNotes({
								query,
								path: safeSinglePath,
								prefix,
								contextLines,
								maxMatchesPerFile,
								limit,
							});
							const filtered = matches
								.filter((m) => !isMcpProtectedPath(m.path))
								.map((m) => ({
									...m,
									updatedAt: new Date(m.updatedAt).toISOString(),
								}));
							return mcpJson(filtered);
						} catch (err) {
							return formatError(err);
						}
					},
				);

				server.registerTool(
					"read_note",
					{
						...readOnlyToolMeta("Read Note"),
						description:
							"Read a note's text and version (also extracts Markdown from .docx/.xlsx/.xls/.odt/.ods). Supports optional 1-based startLine/endLine slicing.",
						inputSchema: z.object({
							path: z.string().min(1),
							startLine: z.number().int().min(1).optional().describe("1-based start line"),
							endLine: z.number().int().min(1).optional().describe("1-based inclusive end line"),
						}),
					},
					async ({ path, startLine, endLine }) => {
						try {
							const normalized = assertReadablePath(path);
							if (!isTextNotePath(normalized)) {
								const meta = await vault.getFileMeta(normalized);
								if (!meta || meta.deleted === 1)
									throw new NotFoundError(`File not found: ${normalized}`);
								if (isOfficeDocPath(normalized)) {
									const dotIdx = meta.path.lastIndexOf(".");
									const convertedFrom = dotIdx >= 0 ? meta.path.slice(dotIdx).toLowerCase() : "";
									const { markdown, cached } = await readOfficeDocMarkdown(vault, env, meta);
									const sliced = sliceNoteLines(markdown, startLine, endLine);
									const hasSlice = startLine !== undefined || endLine !== undefined;
									return mcpJson({
										path: meta.path,
										version: meta.version,
										sha256: meta.sha256,
										updatedAt: new Date(meta.updated_at).toISOString(),
										updatedBy: meta.updated_by,
										convertedFrom,
										readOnlyConversion: true,
										cached,
										content: sliced.content,
										...(hasSlice
											? {
													truncated: sliced.truncated,
													totalLines: sliced.totalLines,
													totalChars: sliced.totalChars,
													startLine: sliced.startLine,
													endLine: sliced.endLine,
													...(sliced.hint ? { hint: sliced.hint } : {}),
												}
											: {}),
									});
								}
								const hint = binaryHintForPath(meta.path);
								return mcpJson({
									path: meta.path,
									binary: true,
									contentType: meta.content_type,
									size: meta.size,
									version: meta.version,
									...(hint ? { hint } : {}),
								});
							}
							const { meta, content } = await vault.readNoteText(normalized, {
								maxBytes: MAX_MCP_TEXT_READ_BYTES,
							});
							const sliced = sliceNoteLines(content, startLine, endLine);
							const hasSlice = startLine !== undefined || endLine !== undefined;
							return mcpJson({
								path: meta.path,
								version: meta.version,
								sha256: meta.sha256,
								updatedAt: new Date(meta.updated_at).toISOString(),
								updatedBy: meta.updated_by,
								content: sliced.content,
								...(hasSlice
									? {
											truncated: sliced.truncated,
											totalLines: sliced.totalLines,
											totalChars: sliced.totalChars,
											startLine: sliced.startLine,
											endLine: sliced.endLine,
											...(sliced.hint ? { hint: sliced.hint } : {}),
										}
									: {}),
							});
						} catch (err) {
							return formatError(err);
						}
					},
				);

				server.registerTool(
					"read_notes_batch",
					{
						...readOnlyToolMeta("Read Notes Batch"),
						description:
							"Read up to 10 text notes in one call (bounded by a 12 MB total payload budget).",
						inputSchema: z.object({
							paths: z.array(z.string().min(1)).min(1).max(10),
						}),
					},
					async ({ paths }) => {
						const items: Array<Record<string, unknown>> = Array.from({ length: paths.length });
						const toRead: Array<{ index: number; meta: FileRecord }> = [];
						let budgetedBytes = 0;

						// Step 1: Validate paths and check metadata first to enforce cumulative byte budget before reading R2.
						for (let i = 0; i < paths.length; i++) {
							const rawPath = paths[i];
							try {
								const normalized = assertReadablePath(rawPath);
								const meta = await vault.getFileMeta(normalized);
								if (!meta || meta.deleted === 1) {
									items[i] = { path: normalized, error: `File not found: ${normalized}` };
									continue;
								}
								if (!isTextNotePath(normalized)) {
									const hint = binaryHintForPath(meta.path);
									items[i] = {
										path: meta.path,
										binary: true,
										contentType: meta.content_type,
										size: meta.size,
										version: meta.version,
										...(hint ? { hint } : {}),
									};
									continue;
								}
								if (meta.size > MAX_MCP_TEXT_READ_BYTES) {
									items[i] = {
										path: meta.path,
										error: `Note "${meta.path}" (${(meta.size / (1024 * 1024)).toFixed(2)} MB) exceeds max text read limit (${(MAX_MCP_TEXT_READ_BYTES / (1024 * 1024)).toFixed(0)} MB).`,
									};
									continue;
								}
								if (budgetedBytes + meta.size > MAX_MCP_BATCH_TOTAL_BYTES) {
									items[i] = {
										path: meta.path,
										error: `Batch read byte limit (${(MAX_MCP_BATCH_TOTAL_BYTES / (1024 * 1024)).toFixed(0)} MB) exceeded; read this note separately via read_note.`,
									};
									continue;
								}
								budgetedBytes += meta.size;
								toRead.push({ index: i, meta });
							} catch (err) {
								const safeErr =
									err instanceof VaultPathError ||
									err instanceof NotFoundError ||
									err instanceof ConflictError ||
									err instanceof QuotaExceededError
										? err.message
										: "Failed to read note";
								if (safeErr === "Failed to read note") {
									console.error(`read_notes_batch metadata error for ${rawPath}:`, err);
								}
								items[i] = { path: rawPath, error: safeErr };
							}
						}

						// Step 2: Fetch approved notes with bounded concurrency to avoid Worker isolate OOM.
						for (let offset = 0; offset < toRead.length; offset += MCP_BATCH_CONCURRENCY) {
							const slice = toRead.slice(offset, offset + MCP_BATCH_CONCURRENCY);
							await Promise.all(
								slice.map(async ({ index, meta }) => {
									try {
										const { meta: latestMeta, content } = await vault.readNoteText(meta.path, {
											maxBytes: MAX_MCP_TEXT_READ_BYTES,
										});
										items[index] = {
											path: latestMeta.path,
											version: latestMeta.version,
											updatedAt: new Date(latestMeta.updated_at).toISOString(),
											content,
										};
									} catch (err) {
										const safeErr =
											err instanceof VaultPathError ||
											err instanceof NotFoundError ||
											err instanceof ConflictError ||
											err instanceof QuotaExceededError
												? err.message
												: "Failed to read note";
										if (safeErr === "Failed to read note") {
											console.error(`read_notes_batch read error for ${meta.path}:`, err);
										}
										items[index] = { path: meta.path, error: safeErr };
									}
								}),
							);
						}

						return mcpJson(items);
					},
				);

				server.registerTool(
					"list_revisions",
					{
						...readOnlyToolMeta("List Note Revisions"),
						description: "List archived revision metadata for a note.",
						inputSchema: z.object({
							path: z.string().min(1),
							limit: z.number().int().min(1).max(50).optional(),
						}),
					},
					async ({ path, limit }) => {
						try {
							const normalized = assertReadablePath(path);
							const revisions = await vault.listRevisions(normalized, limit ?? 20);
							return mcpText(
								JSON.stringify(
									revisions.map((r) => ({
										version: r.version,
										size: r.size,
										reason: r.reason,
										createdAt: new Date(r.created_at).toISOString(),
										createdBy: r.created_by,
									})),
								),
							);
						} catch (err) {
							return formatError(err);
						}
					},
				);

				server.registerTool(
					"get_revision_content",
					{
						...readOnlyToolMeta("Get Revision Content"),
						description: "Read archived text content of a specific revision.",
						inputSchema: z.object({
							path: z.string().min(1),
							version: z.number().int().min(1).describe("Version from list_revisions"),
						}),
					},
					async ({ path, version }) => {
						try {
							const normalized = assertReadablePath(path);
							if (!isTextNotePath(normalized)) {
								return mcpText(`Cannot read binary revision content as text: ${normalized}`, true);
							}
							const { revision, content } = await vault.readRevisionText(normalized, version, {
								maxBytes: MAX_MCP_TEXT_READ_BYTES,
							});
							return mcpText(
								JSON.stringify({
									path: revision.path,
									version: revision.version,
									reason: revision.reason,
									createdAt: new Date(revision.created_at).toISOString(),
									createdBy: revision.created_by,
									content,
								}),
							);
						} catch (err) {
							return formatError(err);
						}
					},
				);

				server.registerTool(
					"read_image",
					{
						...readOnlyToolMeta("Read Image"),
						description: "Read an image (.png/.jpg/.jpeg/.gif/.webp) for direct visual inspection.",
						inputSchema: z.object({
							path: z.string().min(1),
							includeAiDescription: z
								.boolean()
								.optional()
								.describe("Also generate text caption (default false)"),
						}),
					},
					async ({ path, includeAiDescription }) => {
						try {
							const normalized = assertReadablePath(path);
							if (!isImagePath(normalized)) {
								return mcpText(
									`File "${normalized}" is not a supported image (.png, .jpg, .jpeg, .gif, .webp).`,
									true,
								);
							}
							const meta = await vault.getFileMeta(normalized);
							if (!meta || meta.deleted === 1) {
								throw new NotFoundError(`File not found: ${normalized}`);
							}
							if (meta.size > MAX_MCP_IMAGE_BYTES) {
								const sizeMb = (meta.size / (1024 * 1024)).toFixed(2);
								return mcpText(
									`Image "${normalized}" (${sizeMb} MB) exceeds the 6 MB MCP image read limit.`,
									true,
								);
							}

							const { object } = await vault.readFile(normalized);
							const bytes = await object.arrayBuffer();
							const base64 = arrayBufferToBase64(bytes);
							const mimeType =
								meta.content_type && meta.content_type.startsWith("image/")
									? meta.content_type
									: guessContentType(normalized);

							const metaPayload: Record<string, unknown> = {
								path: meta.path,
								mimeType,
								size: meta.size,
								version: meta.version,
								updatedAt: new Date(meta.updated_at).toISOString(),
							};

							if (includeAiDescription && env.AI) {
								const basename = normalized.slice(normalized.lastIndexOf("/") + 1);
								try {
									const desc = await withTimeout(
										env.AI.toMarkdown({
											name: basename,
											blob: new Blob([bytes], { type: mimeType }),
										}),
										AI_CONVERT_TIMEOUT_MS,
										`AI image description (${normalized})`,
									);
									if (desc.format === "error" || typeof desc.data !== "string") {
										console.warn(
											`AI image description failed for ${normalized}:`,
											desc.format === "error" ? desc.error : "non-string payload",
										);
										metaPayload.aiDescriptionError = "AI image description unavailable.";
									} else {
										metaPayload.aiDescription = sanitizeExtractedText(desc.data);
									}
								} catch (aiErr) {
									console.warn(`AI image description error for ${normalized}:`, aiErr);
									metaPayload.aiDescriptionError = "AI image description unavailable.";
								}
							}

							return {
								content: [
									{
										type: "text" as const,
										text: JSON.stringify(metaPayload),
									},
									{
										type: "image" as const,
										data: base64,
										mimeType,
									},
								],
							};
						} catch (err) {
							return formatError(err);
						}
					},
				);

				server.registerTool(
					"read_pdf",
					{
						...readOnlyToolMeta("Read PDF"),
						description:
							"Extract PDF text (including PPT tables and CJK text) by page range or search keywords across pages. Supports large PDFs up to 50 MB via on-demand page slicing.",
						inputSchema: z.object({
							path: z.string().min(1),
							startPage: z
								.number()
								.int()
								.min(1)
								.optional()
								.describe(
									"1-based start page (default 1; also sets search start page on large/long PDFs)",
								),
							endPage: z
								.number()
								.int()
								.min(1)
								.optional()
								.describe(
									"1-based inclusive end page (default: end of document; output is automatically bounded by maxChars with nextPage)",
								),
							charOffset: z
								.number()
								.int()
								.min(0)
								.optional()
								.describe(
									"0-based character offset within startPage when continuing a single page truncated at maxChars",
								),
							query: z
								.string()
								.min(1)
								.optional()
								.describe(
									"Keyword to search across pages (on uncached large/long PDFs, searches a window from startPage and returns nextSearchPage)",
								),
							maxChars: z
								.number()
								.int()
								.min(1000)
								.max(60000)
								.optional()
								.describe("Max output chars (default 20000, max 60000)"),
							forceRefresh: z
								.boolean()
								.optional()
								.describe(
									"Bypass cached Markdown extraction and re-extract from PDF (default false)",
								),
						}),
					},
					async ({ path, startPage, endPage, charOffset, query, maxChars, forceRefresh }) => {
						const startedAt = Date.now();
						let cached = false;
						let extractor = "cache";
						try {
							const normalized = assertReadablePath(path);
							if (!isPdfPath(normalized)) {
								return mcpText(`File "${normalized}" is not a .pdf document.`, true);
							}
							const meta = await vault.getFileMeta(normalized);
							if (!meta || meta.deleted === 1) {
								throw new NotFoundError(`File not found: ${normalized}`);
							}

							const sizeMb = (meta.size / (1024 * 1024)).toFixed(1);
							let markdown = forceRefresh ? null : await vault.getCachedPdfMarkdown(meta.sha256);
							if (markdown !== null && markdown.trim().length === 0) {
								markdown = null;
							}
							cached = markdown !== null;

							if (markdown === null) {
								if (meta.size > MAX_PDF_RANGE_EXTRACT_BYTES) {
									console.log(
										JSON.stringify({
											event: "mcp_tool",
											tool: "read_pdf",
											status: "rejected_size",
											cached: false,
											sizeBytes: meta.size,
											durationMs: Date.now() - startedAt,
										}),
									);
									return mcpText(
										`PDF "${normalized}" (${sizeMb} MB) exceeds the edge PDF extraction limit (max 50 MB). Split the PDF into smaller chapter files or summarize key chapters into Markdown notes in Obsidian.`,
										true,
									);
								}

								const needsLock = meta.size > LARGE_PDF_LOCK_THRESHOLD_BYTES;

								// Tier 2 (22-50 MB): stream only needed pages via R2 byte-range requests without downloading the whole file.
								if (meta.size > MAX_PDF_DIRECT_EXTRACT_BYTES) {
									extractor = "pdfjs-range";
									let rangeResult: Awaited<ReturnType<typeof inspectAndExtractOrSearchPdf>>;
									try {
										rangeResult = await withLargePdfLock(needsLock, () =>
											withAbortableTimeout(
												(signal) =>
													inspectAndExtractOrSearchPdf(
														{
															rangeReader: {
																size: meta.size,
																readRange: async (offset, length) => {
																	if (signal.aborted) {
																		throw signal.reason instanceof Error
																			? signal.reason
																			: new Error("PDF range read aborted");
																	}
																	const obj = await vault.readFileRangeByMeta(meta, {
																		offset,
																		length,
																	});
																	if (!obj) {
																		throw new NotFoundError(
																			`PDF object missing in R2: ${normalized}`,
																		);
																	}
																	return obj.arrayBuffer();
																},
															},
														},
														{
															query,
															startPage,
															endPage,
															maxChars,
															charOffset,
															signal,
														},
													),
												PDF_PARSE_TIMEOUT_MS,
												`PDF range extraction (${normalized})`,
											),
										);
									} catch (pdfErr) {
										if (pdfErr instanceof NotFoundError) throw pdfErr;
										console.warn(`PDF.js range extraction failed for ${normalized}:`, pdfErr);
										console.log(
											JSON.stringify({
												event: "mcp_tool",
												tool: "read_pdf",
												extractor,
												status: "error",
												cached: false,
												sizeBytes: meta.size,
												durationMs: Date.now() - startedAt,
											}),
										);
										return mcpText(
											classifyAiConversionError(pdfErr, normalized, sizeMb, "PDF"),
											true,
										);
									}

									if (rangeResult.kind === "searched") {
										const sr = rangeResult.result;
										const budgetLabel =
											sr.rangeBudgetReason === "bytes"
												? "the 8 MB range byte budget (large embedded fonts or media streams)"
												: "the range chunk budget";
										if (sr.searchedEndPage < sr.searchedStartPage && sr.rangeBudgetReached) {
											return mcpText(
												`PDF "${normalized}" (${sizeMb} MB) exceeded ${budgetLabel} for this search. Retry with a narrower page window (e.g. startPage=${startPage ?? 1}, endPage=${(startPage ?? 1) + 4}).`,
												true,
											);
										}
										const warnings: string[] = [];
										if (sr.rangeBudgetReached) {
											warnings.push(
												sr.nextSearchPage !== null
													? `Search stopped early at page ${sr.searchedEndPage} due to ${budgetLabel}; continue with startPage=${sr.nextSearchPage}.`
													: `Search stopped early due to ${budgetLabel}; retry with a narrower page window.`,
											);
										}
										if (
											sr.searchedEndPage >= sr.searchedStartPage &&
											sr.extractedCharsInWindow < 30
										) {
											warnings.push(
												"Extracted text in the searched page window is nearly empty; this PDF may be a scanned image-only document without an embedded text layer.",
											);
										}
										const warning = warnings.length > 0 ? warnings.join(" ") : undefined;
										const payload = JSON.stringify({
											path: meta.path,
											version: meta.version,
											size: meta.size,
											totalPages: sr.totalPages,
											cached: false,
											extractor,
											query,
											searchedStartPage: sr.searchedStartPage,
											searchedEndPage: sr.searchedEndPage,
											nextSearchPage: sr.nextSearchPage,
											rangeBudgetReached: sr.rangeBudgetReached,
											...(sr.rangeBudgetReason ? { rangeBudgetReason: sr.rangeBudgetReason } : {}),
											matchCount: sr.matches.length,
											matches: sr.matches,
											...(warning ? { warning } : {}),
										});
										console.log(
											JSON.stringify({
												event: "mcp_tool",
												tool: "read_pdf",
												mode: "search",
												extractor,
												status: "ok",
												cached: false,
												rangeRequests: sr.rangeRequests,
												rangeBytes: sr.rangeBytes,
												rangeBudgetReached: sr.rangeBudgetReached,
												...(sr.rangeBudgetReason
													? { rangeBudgetReason: sr.rangeBudgetReason }
													: {}),
												payloadBytes: textEncoder.encode(payload).byteLength,
												durationMs: Date.now() - startedAt,
											}),
										);
										return mcpText(payload);
									}

									const er = rangeResult.result;
									const extractBudgetLabel =
										er.rangeBudgetReason === "bytes"
											? "the 8 MB range byte budget (large embedded fonts or media streams)"
											: "the range chunk budget";
									if (er.pages.length === 0 && er.rangeBudgetReached) {
										return mcpText(
											`PDF "${normalized}" (${sizeMb} MB) exceeded ${extractBudgetLabel} for this request. Retry with a narrower page range (e.g. startPage=${startPage ?? 1}, endPage=${(startPage ?? 1) + 4}).`,
											true,
										);
									}
									const sliced = slicePdfPages(
										{ metadata: er.metadata, pages: er.pages },
										{
											startPage,
											endPage,
											maxChars,
											charOffset,
											totalPagesOverride: er.totalPages,
										},
									);
									const extractedChars = er.pages.reduce(
										(sum, p) => sum + p.content.replace(/\s+/g, "").length,
										0,
									);
									const warnings: string[] = [];
									if (er.rangeBudgetReached) {
										warnings.push(
											sliced.nextPage !== null
												? `Extraction stopped early at page ${sliced.endPage} due to ${extractBudgetLabel}; continue with startPage=${sliced.nextPage}.`
												: `Extraction stopped early due to ${extractBudgetLabel}; retry with a narrower page range.`,
										);
									}
									if (extractedChars < 30) {
										warnings.push(
											"Extracted text in the requested page range is nearly empty; these pages may be scanned images without an embedded text layer.",
										);
									}
									const warning = warnings.length > 0 ? warnings.join(" ") : undefined;
									const payload = JSON.stringify({
										path: meta.path,
										version: meta.version,
										size: meta.size,
										cached: false,
										extractor,
										rangeBudgetReached: er.rangeBudgetReached,
										...(er.rangeBudgetReason ? { rangeBudgetReason: er.rangeBudgetReason } : {}),
										...sliced,
										...(warning ? { warning } : {}),
									});
									console.log(
										JSON.stringify({
											event: "mcp_tool",
											tool: "read_pdf",
											mode: "slice",
											extractor,
											status: "ok",
											cached: false,
											truncated: sliced.truncated,
											rangeRequests: er.rangeRequests,
											rangeBytes: er.rangeBytes,
											rangeBudgetReached: er.rangeBudgetReached,
											...(er.rangeBudgetReason ? { rangeBudgetReason: er.rangeBudgetReason } : {}),
											payloadBytes: textEncoder.encode(payload).byteLength,
											durationMs: Date.now() - startedAt,
										}),
									);
									return mcpText(payload);
								}

								// Tier 1 (<= 22 MB): single R2 read + PDF.js extraction (full-doc cache for <= 100 pages; on-demand slice for > 100 pages).
								const outcome = await withLargePdfLock(needsLock, async () => {
									const { object } = await vault.readFile(normalized);
									let aiFallbackBytes: ArrayBuffer | null = await object.arrayBuffer();
									let pdfBytes: Uint8Array | null = new Uint8Array(aiFallbackBytes);
									if (meta.size > MAX_PDF_AI_CONVERT_BYTES || !env.AI) {
										aiFallbackBytes = null;
									}

									let pdfJsFailure: unknown = null;
									let directParsed: Awaited<
										ReturnType<typeof inspectAndExtractOrSearchPdf>
									> | null = null;
									try {
										const dataForParse = pdfBytes;
										pdfBytes = null;
										directParsed = await withAbortableTimeout(
											(signal) =>
												inspectAndExtractOrSearchPdf(
													{ data: dataForParse },
													{
														query,
														startPage,
														endPage,
														maxChars,
														charOffset,
														extractAllIfPagesAtMost: MAX_PDF_FULL_CACHE_PAGES,
														signal,
													},
												),
											PDF_PARSE_TIMEOUT_MS,
											`PDF text extraction (${normalized})`,
										);
									} catch (pdfErr) {
										pdfJsFailure = pdfErr;
										console.warn(`PDF.js extraction failed for ${normalized}:`, pdfErr);
									}

									// Long PDF (> 100 pages) in direct buffer: return on-demand search or page slice without caching all pages.
									if (directParsed && directParsed.kind === "searched") {
										return { kind: "sliced-search" as const, result: directParsed.result };
									}
									if (
										directParsed &&
										directParsed.kind === "extracted" &&
										!directParsed.result.fullDocumentExtracted
									) {
										return { kind: "sliced-extract" as const, result: directParsed.result };
									}

									let extractedMarkdown: string | null = null;
									let usedExtractor = "pdfjs";
									let pdfJsNonWsChars = 0;

									if (directParsed && directParsed.kind === "extracted") {
										const docMd = formatPdfDocumentMarkdown({
											metadata: directParsed.result.metadata,
											pages: directParsed.result.pages,
										});
										pdfJsNonWsChars = directParsed.result.pages.reduce(
											(sum, p) => sum + p.content.replace(/\s+/g, "").length,
											0,
										);
										extractedMarkdown = docMd;
									}

									// Fallback to Workers AI toMarkdown only if PDF.js failed or yielded near-empty text (scanned PDF) and file <= 10 MB.
									const shouldFallbackToAi =
										(pdfJsFailure !== null || pdfJsNonWsChars < 30) &&
										meta.size <= MAX_PDF_AI_CONVERT_BYTES &&
										aiFallbackBytes !== null &&
										Boolean(env.AI);

									if (shouldFallbackToAi && env.AI && aiFallbackBytes !== null) {
										const basename = normalized.slice(normalized.lastIndexOf("/") + 1);
										try {
											const converted = await withTimeout(
												env.AI.toMarkdown({
													name: basename,
													blob: new Blob([aiFallbackBytes], { type: "application/pdf" }),
												}),
												AI_CONVERT_TIMEOUT_MS,
												`PDF extraction (${normalized})`,
											);
											if (converted.format === "error") {
												console.warn(
													`Workers AI PDF fallback failed for ${normalized}:`,
													converted.error,
												);
												if (pdfJsFailure !== null) {
													return {
														kind: "error" as const,
														message: classifyAiConversionError(
															converted.error,
															normalized,
															sizeMb,
															"PDF",
														),
													};
												}
											} else if (typeof converted.data === "string") {
												const aiMd = sanitizeExtractedText(converted.data);
												const aiNonWs = aiMd.replace(/\s+/g, "").length;
												if (pdfJsFailure !== null || aiNonWs > pdfJsNonWsChars) {
													extractedMarkdown = aiMd;
													usedExtractor = "workers-ai";
												}
											}
										} catch (aiErr) {
											console.warn(`Workers AI PDF fallback error for ${normalized}:`, aiErr);
											if (pdfJsFailure !== null) {
												return {
													kind: "error" as const,
													message: classifyAiConversionError(aiErr, normalized, sizeMb, "PDF"),
												};
											}
										}
									} else if (pdfJsFailure !== null) {
										return {
											kind: "error" as const,
											message: classifyAiConversionError(pdfJsFailure, normalized, sizeMb, "PDF"),
										};
									}

									return {
										kind: "markdown" as const,
										markdown: extractedMarkdown ?? "",
										extractor: usedExtractor,
									};
								});

								if (outcome.kind === "error") {
									console.log(
										JSON.stringify({
											event: "mcp_tool",
											tool: "read_pdf",
											status: "error",
											cached: false,
											sizeBytes: meta.size,
											durationMs: Date.now() - startedAt,
										}),
									);
									return mcpText(outcome.message, true);
								}

								if (outcome.kind === "sliced-search") {
									extractor = "pdfjs-slice";
									const sr = outcome.result;
									const scannedWarning =
										sr.searchedEndPage >= sr.searchedStartPage && sr.extractedCharsInWindow < 30
											? "Extracted text in the searched page window is nearly empty; this PDF may be a scanned image-only document without an embedded text layer."
											: undefined;
									const payload = JSON.stringify({
										path: meta.path,
										version: meta.version,
										size: meta.size,
										totalPages: sr.totalPages,
										cached: false,
										extractor,
										query,
										searchedStartPage: sr.searchedStartPage,
										searchedEndPage: sr.searchedEndPage,
										nextSearchPage: sr.nextSearchPage,
										matchCount: sr.matches.length,
										matches: sr.matches,
										...(scannedWarning ? { warning: scannedWarning } : {}),
									});
									console.log(
										JSON.stringify({
											event: "mcp_tool",
											tool: "read_pdf",
											mode: "search",
											extractor,
											status: "ok",
											cached: false,
											payloadBytes: textEncoder.encode(payload).byteLength,
											durationMs: Date.now() - startedAt,
										}),
									);
									return mcpText(payload);
								}

								if (outcome.kind === "sliced-extract") {
									extractor = "pdfjs-slice";
									const er = outcome.result;
									const sliced = slicePdfPages(
										{ metadata: er.metadata, pages: er.pages },
										{
											startPage,
											endPage,
											maxChars,
											charOffset,
											totalPagesOverride: er.totalPages,
										},
									);
									const extractedChars = er.pages.reduce(
										(sum, p) => sum + p.content.replace(/\s+/g, "").length,
										0,
									);
									const warning =
										extractedChars < 30
											? "Extracted text in the requested page range is nearly empty; these pages may be scanned images without an embedded text layer."
											: undefined;
									const payload = JSON.stringify({
										path: meta.path,
										version: meta.version,
										size: meta.size,
										cached: false,
										extractor,
										...sliced,
										...(warning ? { warning } : {}),
									});
									console.log(
										JSON.stringify({
											event: "mcp_tool",
											tool: "read_pdf",
											mode: "slice",
											extractor,
											status: "ok",
											cached: false,
											truncated: sliced.truncated,
											payloadBytes: textEncoder.encode(payload).byteLength,
											durationMs: Date.now() - startedAt,
										}),
									);
									return mcpText(payload);
								}

								markdown = outcome.markdown;
								extractor = outcome.extractor;

								const nonWsChars = markdown.replace(/\s+/g, "").length;
								if (nonWsChars >= MIN_CACHEABLE_EXTRACTED_CHARS) {
									await vault
										.putCachedPdfMarkdown(meta.sha256, markdown)
										.catch((cacheErr) =>
											console.warn("PDF Markdown cache write failed:", cacheErr),
										);
								}
							}

							const parsed = parsePdfMarkdown(markdown);
							const extractedChars = parsed.pages.reduce(
								(sum, p) => sum + p.content.replace(/\s+/g, "").length,
								0,
							);
							const warning =
								extractedChars < 30
									? "Extracted text is nearly empty; this PDF is likely a scanned image-only document without an embedded text layer."
									: undefined;

							if (query) {
								const hits = searchPdfPages(parsed, query, 20);
								const payload = JSON.stringify({
									path: meta.path,
									version: meta.version,
									size: meta.size,
									totalPages:
										parsed.pages.length > 0 ? parsed.pages[parsed.pages.length - 1].page : 0,
									cached,
									extractor,
									query,
									matchCount: hits.length,
									matches: hits,
									...(warning ? { warning } : {}),
								});
								console.log(
									JSON.stringify({
										event: "mcp_tool",
										tool: "read_pdf",
										mode: "search",
										extractor,
										status: "ok",
										cached,
										payloadBytes: textEncoder.encode(payload).byteLength,
										durationMs: Date.now() - startedAt,
									}),
								);
								return mcpText(payload);
							}

							const sliced = slicePdfPages(parsed, { startPage, endPage, maxChars, charOffset });
							const payload = JSON.stringify({
								path: meta.path,
								version: meta.version,
								size: meta.size,
								cached,
								extractor,
								...sliced,
								...(warning ? { warning } : {}),
							});
							console.log(
								JSON.stringify({
									event: "mcp_tool",
									tool: "read_pdf",
									mode: "slice",
									extractor,
									status: "ok",
									cached,
									truncated: sliced.truncated,
									payloadBytes: textEncoder.encode(payload).byteLength,
									durationMs: Date.now() - startedAt,
								}),
							);
							return mcpText(payload);
						} catch (err) {
							console.log(
								JSON.stringify({
									event: "mcp_tool",
									tool: "read_pdf",
									extractor,
									status: "error",
									cached,
									durationMs: Date.now() - startedAt,
								}),
							);
							return formatError(err);
						}
					},
				);
			}

			if (canWrite) {
				server.registerTool(
					"create_note",
					{
						...writeToolMeta("Create Note", { destructive: false, idempotent: false }),
						description: "Create a new note (fails if path already exists).",
						inputSchema: z.object({
							path: z.string().min(1),
							content: z.string(),
						}),
					},
					async ({ path, content }) => {
						try {
							const incomingBytes = assertTextWriteSize(content);
							const safePath = await assertWritableWithQuota(path, { incomingBytes });
							const { meta } = await vault.putFile({
								path: safePath,
								data: content,
								baseVersion: 0,
								updatedBy: actor,
							});
							return mcpText(
								JSON.stringify({
									created: true,
									path: meta.path,
									version: meta.version,
									seq: meta.seq,
								}),
							);
						} catch (err) {
							return formatError(err);
						}
					},
				);

				server.registerTool(
					"update_note",
					{
						...writeToolMeta("Update Note", { destructive: true, idempotent: false }),
						description:
							"Overwrite an existing note (pass expectedVersion for optimistic locking).",
						inputSchema: z.object({
							path: z.string().min(1),
							content: z.string(),
							expectedVersion: z.number().int().min(1),
						}),
					},
					async ({ path, content, expectedVersion }) => {
						try {
							const incomingBytes = assertTextWriteSize(content);
							const safePath = await assertWritableWithQuota(path, { incomingBytes });
							const { meta, unchanged } = await vault.putFile({
								path: safePath,
								data: content,
								baseVersion: expectedVersion,
								updatedBy: actor,
							});
							return mcpText(
								JSON.stringify({
									updated: !unchanged,
									unchanged,
									path: meta.path,
									version: meta.version,
									seq: meta.seq,
								}),
							);
						} catch (err) {
							return formatError(err);
						}
					},
				);

				server.registerTool(
					"upsert_note",
					{
						...writeToolMeta("Upsert Note", { destructive: true, idempotent: true }),
						description: "Create or overwrite a note, archiving prior version in revision history.",
						inputSchema: z.object({
							path: z.string().min(1),
							content: z.string(),
							expectedVersion: z.number().int().min(0).optional().describe("0 requires new file"),
						}),
					},
					async ({ path, content, expectedVersion }) => {
						try {
							const incomingBytes = assertTextWriteSize(content);
							const safePath = await assertWritableWithQuota(path, { incomingBytes });
							const existing = await vault.getFileMeta(safePath);
							const existed = Boolean(existing && existing.deleted === 0);
							const { meta, unchanged } = await vault.putFile({
								path: safePath,
								data: content,
								baseVersion: expectedVersion,
								updatedBy: actor,
							});
							return mcpText(
								JSON.stringify({
									created: !existed,
									updated: existed && !unchanged,
									unchanged,
									path: meta.path,
									version: meta.version,
									seq: meta.seq,
								}),
							);
						} catch (err) {
							return formatError(err);
						}
					},
				);

				server.registerTool(
					"patch_note",
					{
						...writeToolMeta("Patch Note", { destructive: false, idempotent: false }),
						description:
							"Replace one or more exact substrings inside a note atomically without rewriting the whole file. Pass either (oldText + newText) or an ordered edits array.",
						inputSchema: z.object({
							path: z.string().min(1),
							oldText: z
								.string()
								.min(1)
								.optional()
								.describe("Exact substring to match (single-edit mode)"),
							newText: z.string().optional().describe("Replacement text (single-edit mode)"),
							edits: z
								.array(
									z.object({
										oldText: z.string().min(1).describe("Exact substring to match"),
										newText: z.string(),
										replaceAll: z
											.boolean()
											.optional()
											.describe("Replace all matches for this edit (default false)"),
									}),
								)
								.min(1)
								.max(50)
								.optional()
								.describe("Ordered list of atomic edits applied sequentially in one write"),
							expectedVersion: z.number().int().min(1).optional(),
							replaceAll: z
								.boolean()
								.optional()
								.describe(
									"Replace all matches (default false; also used as fallback for edits without replaceAll)",
								),
						}),
					},
					async ({ path, oldText, newText, edits, expectedVersion, replaceAll }) => {
						try {
							const hasSingle = oldText !== undefined || newText !== undefined;
							const hasBatch = edits !== undefined;
							if (hasSingle && hasBatch) {
								return mcpText(
									"Provide either (oldText + newText) or edits, not both in the same patch_note call.",
									true,
								);
							}
							if (!hasBatch && (oldText === undefined || newText === undefined)) {
								return mcpText(
									"Provide either both oldText and newText, or a non-empty edits array.",
									true,
								);
							}

							const editList = hasBatch
								? edits
								: [{ oldText: oldText!, newText: newText!, replaceAll }];

							const safePath = await assertWritableWithQuota(path);
							const { meta, content } = await vault.readNoteText(safePath, {
								maxBytes: MAX_MCP_TEXT_READ_BYTES,
							});
							if (expectedVersion !== undefined && meta.version !== expectedVersion) {
								throw new ConflictError(
									`Version mismatch for ${safePath}: expected ${expectedVersion}, actual ${meta.version}`,
									meta,
								);
							}

							let updated = content;
							const fileUsesCrlf = content.includes("\r\n");
							let totalReplacements = 0;
							for (let i = 0; i < editList.length; i++) {
								const edit = editList[i];
								const useReplaceAll = edit.replaceAll ?? replaceAll ?? false;
								let effectiveOld = edit.oldText;
								let effectiveNew = edit.newText;
								let occurrences = updated.split(effectiveOld).length - 1;
								if (
									occurrences === 0 &&
									fileUsesCrlf &&
									effectiveOld.includes("\n") &&
									!effectiveOld.includes("\r\n")
								) {
									const crlfOld = effectiveOld.replace(/\n/g, "\r\n");
									const crlfOccurrences = updated.split(crlfOld).length - 1;
									if (crlfOccurrences > 0) {
										effectiveOld = crlfOld;
										effectiveNew = effectiveNew.replace(/\r?\n/g, "\r\n");
										occurrences = crlfOccurrences;
									}
								}
								const prefix = hasBatch ? `edits[${i}] ` : "";
								if (occurrences === 0) {
									return mcpText(`${prefix}oldText not found in ${safePath}`, true);
								}
								if (!useReplaceAll && occurrences > 1) {
									return mcpText(
										`${prefix}oldText matched ${occurrences} times in ${safePath}; provide more surrounding context or set replaceAll=true`,
										true,
									);
								}
								const replacedCount = useReplaceAll ? occurrences : 1;
								const projectedChars =
									updated.length + replacedCount * (effectiveNew.length - effectiveOld.length);
								if (projectedChars > MAX_MCP_TEXT_WRITE_BYTES) {
									throw new VaultPathError(
										`Patched note exceeds the MCP text write limit (max ${(MAX_MCP_TEXT_WRITE_BYTES / (1024 * 1024)).toFixed(0)} MB).`,
									);
								}
								updated = useReplaceAll
									? updated.split(effectiveOld).join(effectiveNew)
									: updated.replace(effectiveOld, () => effectiveNew);
								totalReplacements += replacedCount;
							}

							const updatedBytes = assertTextWriteSize(updated, "Patched note");
							const growthBytes = Math.max(0, updatedBytes - meta.size);
							if (growthBytes > 0) {
								await vault.assertWithinR2Quota({ ...quotaEnv, incomingBytes: growthBytes });
							}

							const res = await vault.putFile({
								path: safePath,
								data: updated,
								baseVersion: meta.version,
								updatedBy: actor,
							});
							return mcpText(
								JSON.stringify({
									patched: !res.unchanged,
									editsApplied: editList.length,
									replacements: totalReplacements,
									path: res.meta.path,
									version: res.meta.version,
									seq: res.meta.seq,
								}),
							);
						} catch (err) {
							return formatError(err);
						}
					},
				);

				server.registerTool(
					"append_note",
					{
						...writeToolMeta("Append to Note", { destructive: false, idempotent: false }),
						description: "Append text to the end of a note.",
						inputSchema: z.object({
							path: z.string().min(1),
							text: z.string().min(1),
							createIfMissing: z.boolean().optional().describe("Default true"),
							expectedVersion: z.number().int().min(1).optional(),
						}),
					},
					async ({ path, text, createIfMissing, expectedVersion }) => {
						try {
							const incomingBytes = assertTextWriteSize(text, "Append text");
							const safePath = await assertWritableWithQuota(path, { incomingBytes });
							const existing = await vault.getFileMeta(safePath);
							if (!existing || existing.deleted === 1) {
								if (expectedVersion !== undefined) {
									throw new ConflictError(
										`Version mismatch for ${safePath}: expected ${expectedVersion}, actual 0`,
										existing,
									);
								}
								if (createIfMissing === false) {
									throw new NotFoundError(`File not found: ${safePath}`);
								}
								const { meta } = await vault.putFile({
									path: safePath,
									data: text,
									baseVersion: 0,
									updatedBy: actor,
								});
								return mcpText(
									JSON.stringify({
										created: true,
										path: meta.path,
										version: meta.version,
										seq: meta.seq,
									}),
								);
							}

							const { meta, content } = await vault.readNoteText(safePath, {
								maxBytes: MAX_MCP_TEXT_READ_BYTES,
							});
							if (expectedVersion !== undefined && meta.version !== expectedVersion) {
								throw new ConflictError(
									`Version mismatch for ${safePath}: expected ${expectedVersion}, actual ${meta.version}`,
									meta,
								);
							}
							const separator = content.length === 0 || content.endsWith("\n") ? "" : "\n";
							const nextContent = `${content}${separator}${text}`;
							assertTextWriteSize(nextContent, "Note content");
							const res = await vault.putFile({
								path: safePath,
								data: nextContent,
								baseVersion: meta.version,
								updatedBy: actor,
							});
							return mcpText(
								JSON.stringify({
									appended: true,
									path: res.meta.path,
									version: res.meta.version,
									seq: res.meta.seq,
								}),
							);
						} catch (err) {
							return formatError(err);
						}
					},
				);

				server.registerTool(
					"prepend_note",
					{
						...writeToolMeta("Prepend to Note", { destructive: false, idempotent: false }),
						description: "Insert text at the top of a note (after YAML frontmatter by default).",
						inputSchema: z.object({
							path: z.string().min(1),
							text: z.string().min(1),
							afterFrontmatter: z
								.boolean()
								.optional()
								.describe("Keep YAML frontmatter at top (default true)"),
							createIfMissing: z.boolean().optional().describe("Default true"),
							expectedVersion: z.number().int().min(1).optional(),
						}),
					},
					async ({ path, text, afterFrontmatter, createIfMissing, expectedVersion }) => {
						try {
							const incomingBytes = assertTextWriteSize(text, "Prepend text");
							const safePath = await assertWritableWithQuota(path, { incomingBytes });
							const existing = await vault.getFileMeta(safePath);
							if (!existing || existing.deleted === 1) {
								if (expectedVersion !== undefined) {
									throw new ConflictError(
										`Version mismatch for ${safePath}: expected ${expectedVersion}, actual 0`,
										existing,
									);
								}
								if (createIfMissing === false) {
									throw new NotFoundError(`File not found: ${safePath}`);
								}
								const { meta } = await vault.putFile({
									path: safePath,
									data: text,
									baseVersion: 0,
									updatedBy: actor,
								});
								return mcpText(
									JSON.stringify({
										created: true,
										path: meta.path,
										version: meta.version,
										seq: meta.seq,
									}),
								);
							}

							const { meta, content } = await vault.readNoteText(safePath, {
								maxBytes: MAX_MCP_TEXT_READ_BYTES,
							});
							if (expectedVersion !== undefined && meta.version !== expectedVersion) {
								throw new ConflictError(
									`Version mismatch for ${safePath}: expected ${expectedVersion}, actual ${meta.version}`,
									meta,
								);
							}
							const updated = prependAfterFrontmatter(content, text, afterFrontmatter ?? true);
							assertTextWriteSize(updated, "Note content");
							const res = await vault.putFile({
								path: safePath,
								data: updated,
								baseVersion: meta.version,
								updatedBy: actor,
							});
							return mcpText(
								JSON.stringify({
									prepended: true,
									path: res.meta.path,
									version: res.meta.version,
									seq: res.meta.seq,
								}),
							);
						} catch (err) {
							return formatError(err);
						}
					},
				);

				server.registerTool(
					"update_frontmatter",
					{
						...writeToolMeta("Update Frontmatter", { destructive: false, idempotent: true }),
						description: "Merge or delete YAML frontmatter fields without rewriting the body.",
						inputSchema: z.object({
							path: z.string().min(1),
							set: z
								.record(
									z.string(),
									z.union([z.string(), z.number(), z.boolean(), z.array(z.string()), z.null()]),
								)
								.describe("Fields to merge; null removes the key"),
							expectedVersion: z.number().int().min(1).optional(),
						}),
					},
					async ({ path, set, expectedVersion }) => {
						try {
							const safePath = await assertWritableWithQuota(path);
							const { meta, content } = await vault.readNoteText(safePath, {
								maxBytes: MAX_MCP_TEXT_READ_BYTES,
							});
							if (expectedVersion !== undefined && meta.version !== expectedVersion) {
								throw new ConflictError(
									`Version mismatch for ${safePath}: expected ${expectedVersion}, actual ${meta.version}`,
									meta,
								);
							}
							const updated = mergeFrontmatter(content, set);
							const updatedBytes = assertTextWriteSize(updated, "Note content");
							const growthBytes = Math.max(0, updatedBytes - meta.size);
							if (growthBytes > 0) {
								await vault.assertWithinR2Quota({ ...quotaEnv, incomingBytes: growthBytes });
							}
							const res = await vault.putFile({
								path: safePath,
								data: updated,
								baseVersion: meta.version,
								updatedBy: actor,
							});
							return mcpText(
								JSON.stringify({
									updated: !res.unchanged,
									unchanged: res.unchanged,
									path: res.meta.path,
									version: res.meta.version,
									seq: res.meta.seq,
								}),
							);
						} catch (err) {
							return formatError(err);
						}
					},
				);

				server.registerTool(
					"move_note",
					{
						...writeToolMeta("Move or Rename Note", { destructive: true, idempotent: false }),
						description: "Rename or move a note.",
						inputSchema: z.object({
							fromPath: z.string().min(1),
							toPath: z.string().min(1),
							expectedFromVersion: z.number().int().min(1).optional(),
						}),
					},
					async ({ fromPath, toPath, expectedFromVersion }) => {
						try {
							const safeFrom = await assertWritableWithQuota(fromPath, { requireText: false });
							const safeTo = assertWritablePath(toPath);
							const moved = await vault.moveFile({
								fromPath: safeFrom,
								toPath: safeTo,
								expectedFromVersion,
								updatedBy: actor,
							});
							return mcpText(
								JSON.stringify({
									moved: true,
									from: safeFrom,
									to: moved.to.path,
									version: moved.to.version,
								}),
							);
						} catch (err) {
							return formatError(err);
						}
					},
				);

				server.registerTool(
					"delete_note",
					{
						...writeToolMeta("Delete Note", { destructive: true, idempotent: true }),
						description: "Soft-delete a note (archives content in revision history).",
						inputSchema: z.object({
							path: z.string().min(1),
							expectedVersion: z.number().int().min(1).optional(),
						}),
					},
					async ({ path, expectedVersion }) => {
						try {
							const safePath = assertWritablePath(path);
							const res = await vault.deleteFile({
								path: safePath,
								baseVersion: expectedVersion,
								updatedBy: actor,
							});
							return mcpText(
								JSON.stringify({
									deleted: !res.alreadyDeleted,
									alreadyDeleted: res.alreadyDeleted,
									path: safePath,
									version: res.meta?.version ?? 0,
								}),
							);
						} catch (err) {
							return formatError(err);
						}
					},
				);

				server.registerTool(
					"restore_revision",
					{
						...writeToolMeta("Restore Revision", { destructive: true, idempotent: false }),
						description: "Restore a note to an archived revision.",
						inputSchema: z.object({
							path: z.string().min(1),
							version: z.number().int().min(1),
						}),
					},
					async ({ path, version }) => {
						try {
							const safePath = await assertWritableWithQuota(path, { requireText: false });
							const restored = await vault.restoreRevision({
								path: safePath,
								version,
								updatedBy: actor,
							});
							return mcpText(
								JSON.stringify({
									restored: true,
									path: restored.path,
									newVersion: restored.version,
								}),
							);
						} catch (err) {
							return formatError(err);
						}
					},
				);
			}

			return server;
		};
	}

	const handlerOptions = {
		route: "/mcp",
		authContext: { props },
		// `/mcp` is protected by OAuth Bearer tokens (not ambient cookies) and sits behind
		// OAuthProvider's own CORS middleware (`withCorsHeaders`). Allowing any browser Origin
		// avoids 403 rejections for web-based MCP clients on custom domains.
		allowedOriginHostnames: "*" as const,
		corsOptions: false as const,
	};
	const initHandler = createMcpHandler(buildServerFactory(true), handlerOptions);
	const fastHandler = createMcpHandler(buildServerFactory(false), handlerOptions);

	return async (request: Request, reqEnv: Env, ctx: ExecutionContext): Promise<Response> => {
		const isInit = await isInitializeMcpRequest(request);
		return (isInit ? initHandler : fastHandler)(request, reqEnv, ctx);
	};
}
