import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler, getMcpAuthContext } from "agents/mcp/server";
import { z } from "zod";
import { mergeFrontmatter, prependAfterFrontmatter } from "../vault/frontmatter.ts";
import {
	arrayBufferToBase64,
	parsePdfMarkdown,
	searchPdfPages,
	slicePdfPages,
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
const MAX_PDF_AI_CONVERT_BYTES = 20 * 1024 * 1024;
const MAX_AGENTS_MD_CHARS = 8000;
const DEFAULT_VAULT_TIMEZONE = "Asia/Shanghai";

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
			? `${custom.slice(0, MAX_AGENTS_MD_CHARS)}\n\n[Truncated at ${MAX_AGENTS_MD_CHARS} chars; call read_note("AGENTS.md") for full rules.]`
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
	if (existing !== null) {
		return { markdown: existing, cached: true };
	}
	const sizeMb = (meta.size / (1024 * 1024)).toFixed(1);
	if (meta.size > MAX_PDF_AI_CONVERT_BYTES) {
		throw new VaultPathError(
			`Document "${meta.path}" (${sizeMb} MB) exceeds the edge conversion limit (max 20 MB).`,
		);
	}
	if (!env.AI) {
		throw new Error("Workers AI binding is not configured on this server.");
	}
	const { object } = await vault.readFile(meta.path);
	const bytes = await object.arrayBuffer();
	const basename = meta.path.slice(meta.path.lastIndexOf("/") + 1);
	const mimeType =
		meta.content_type && meta.content_type !== "application/octet-stream"
			? meta.content_type
			: guessContentType(meta.path);
	const converted = await env.AI.toMarkdown({
		name: basename,
		blob: new Blob([bytes], { type: mimeType }),
	});
	if (converted.format === "error") {
		console.warn(`Office document conversion failed for ${meta.path}:`, converted.error);
		throw new VaultPathError(`Failed to extract text from "${meta.path}" (${sizeMb} MB).`);
	}
	await vault
		.putCachedDocMarkdown(meta.sha256, converted.data)
		.catch((cacheErr) => console.warn("Doc Markdown cache write failed:", cacheErr));
	return { markdown: converted.data, cached: false };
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

export function createVaultMcpHandler(env: Env, props: McpAuthProps) {
	const scopes = props.scope ?? [];
	const canWrite = scopes.includes("mcp:write");
	const canRead = scopes.includes("mcp:read") || canWrite;
	const vaultTimezone = env.VAULT_TIMEZONE?.trim() || DEFAULT_VAULT_TIMEZONE;

	async function createServer() {
		const vault = new VaultService(env);
		const instructions = await buildMcpInstructions(vault, vaultTimezone, canWrite);

		const server = new McpServer(
			{
				name: "obsidian-cloud-sync",
				version: "0.3.0",
			},
			{ instructions },
		);

		const authProps = (getMcpAuthContext()?.props as McpAuthProps | undefined) ?? props;
		const actor = `mcp:${authProps.userId || "owner"}`;
		const envRecord = env as unknown as Record<string, string | undefined>;
		const quotaEnv = {
			accountId: envRecord.CF_ACCOUNT_ID,
			apiToken: envRecord.CF_API_TOKEN,
			quotaGb: envRecord.R2_QUOTA_GB,
		};
		const assertWritableWithQuota = async (rawPath: string): Promise<string> => {
			const safe = assertWritablePath(rawPath);
			await vault.assertWithinR2Quota(quotaEnv);
			return safe;
		};

		if (canRead) {
			server.registerTool(
				"get_vault_stats",
				{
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
						const cleanPrefix = prefix ? prefix.trim().replace(/^[/\\]+|[/\\]+$/g, "") : undefined;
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
					description: "Read up to 10 text notes in one call.",
					inputSchema: z.object({
						paths: z.array(z.string().min(1)).min(1).max(10),
					}),
				},
				async ({ paths }) => {
					const items = await Promise.all(
						paths.map(async (rawPath) => {
							try {
								const normalized = assertReadablePath(rawPath);
								if (!isTextNotePath(normalized)) {
									const meta = await vault.getFileMeta(normalized);
									if (!meta || meta.deleted === 1) {
										return { path: normalized, error: `File not found: ${normalized}` };
									}
									const hint = binaryHintForPath(meta.path);
									return {
										path: meta.path,
										binary: true,
										contentType: meta.content_type,
										size: meta.size,
										version: meta.version,
										...(hint ? { hint } : {}),
									};
								}
								const { meta, content } = await vault.readNoteText(normalized, {
									maxBytes: MAX_MCP_TEXT_READ_BYTES,
								});
								return {
									path: meta.path,
									version: meta.version,
									updatedAt: new Date(meta.updated_at).toISOString(),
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
									console.error(`read_notes_batch error for ${rawPath}:`, err);
								}
								return {
									path: rawPath,
									error: safeErr,
								};
							}
						}),
					);
					return mcpJson(items);
				},
			);

			server.registerTool(
				"list_revisions",
				{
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
								const desc = await env.AI.toMarkdown({
									name: basename,
									blob: new Blob([bytes], { type: mimeType }),
								});
								if (desc.format === "error") {
									console.warn(`AI image description failed for ${normalized}:`, desc.error);
									metaPayload.aiDescriptionError = "AI image description unavailable.";
								} else {
									metaPayload.aiDescription = desc.data;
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
					description:
						"Extract PDF text as Markdown by page range or search keywords across pages.",
					inputSchema: z.object({
						path: z.string().min(1),
						startPage: z
							.number()
							.int()
							.min(1)
							.optional()
							.describe("1-based start page (default 1)"),
						endPage: z
							.number()
							.int()
							.min(1)
							.optional()
							.describe(
								"1-based inclusive end page (default: end of document; output is automatically bounded by maxChars with nextPage)",
							),
						query: z.string().min(1).optional().describe("Keyword to search across all pages"),
						maxChars: z
							.number()
							.int()
							.min(1000)
							.max(60000)
							.optional()
							.describe("Max output chars (default 20000, max 60000)"),
					}),
				},
				async ({ path, startPage, endPage, query, maxChars }) => {
					try {
						const normalized = assertReadablePath(path);
						if (!isPdfPath(normalized)) {
							return mcpText(`File "${normalized}" is not a .pdf document.`, true);
						}
						const meta = await vault.getFileMeta(normalized);
						if (!meta || meta.deleted === 1) {
							throw new NotFoundError(`File not found: ${normalized}`);
						}

						let markdown = await vault.getCachedPdfMarkdown(meta.sha256);
						const cached = markdown !== null;

						if (markdown === null) {
							const sizeMb = (meta.size / (1024 * 1024)).toFixed(1);
							if (meta.size > MAX_PDF_AI_CONVERT_BYTES) {
								return mcpText(
									`PDF "${normalized}" (${sizeMb} MB) exceeds the edge PDF extraction limit (max 20 MB, and Workers AI toMarkdown typically caps around 10 MB). Split the PDF into smaller chapter files or summarize key chapters into Markdown notes in Obsidian.`,
									true,
								);
							}
							if (!env.AI) {
								return mcpText("Workers AI binding is not configured on this server.", true);
							}

							const { object } = await vault.readFile(normalized);
							const bytes = await object.arrayBuffer();
							const basename = normalized.slice(normalized.lastIndexOf("/") + 1);
							try {
								const converted = await env.AI.toMarkdown({
									name: basename,
									blob: new Blob([bytes], { type: "application/pdf" }),
								});
								if (converted.format === "error") {
									console.warn(`PDF extraction failed for ${normalized}:`, converted.error);
									return mcpText(
										`Failed to extract text from PDF "${normalized}" (${sizeMb} MB).`,
										true,
									);
								}
								markdown = converted.data;
							} catch (aiErr) {
								console.warn(`PDF extraction error for ${normalized}:`, aiErr);
								return mcpText(
									`Failed to extract text from PDF "${normalized}" (${sizeMb} MB).`,
									true,
								);
							}

							await vault
								.putCachedPdfMarkdown(meta.sha256, markdown)
								.catch((cacheErr) => console.warn("PDF Markdown cache write failed:", cacheErr));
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
							return mcpText(
								JSON.stringify({
									path: meta.path,
									version: meta.version,
									size: meta.size,
									totalPages: parsed.pages.length,
									cached,
									query,
									matchCount: hits.length,
									matches: hits,
									...(warning ? { warning } : {}),
								}),
							);
						}

						const sliced = slicePdfPages(parsed, { startPage, endPage, maxChars });
						return mcpText(
							JSON.stringify({
								path: meta.path,
								version: meta.version,
								size: meta.size,
								cached,
								...sliced,
								...(warning ? { warning } : {}),
							}),
						);
					} catch (err) {
						return formatError(err);
					}
				},
			);
		}

		if (canWrite) {
			server.registerTool(
				"create_note",
				{
					description: "Create a new note (fails if path already exists).",
					inputSchema: z.object({
						path: z.string().min(1),
						content: z.string(),
					}),
				},
				async ({ path, content }) => {
					try {
						const safePath = await assertWritableWithQuota(path);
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
					description: "Overwrite an existing note (pass expectedVersion for optimistic locking).",
					inputSchema: z.object({
						path: z.string().min(1),
						content: z.string(),
						expectedVersion: z.number().int().min(1),
					}),
				},
				async ({ path, content, expectedVersion }) => {
					try {
						const safePath = await assertWritableWithQuota(path);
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
					description: "Create or overwrite a note, archiving prior version in revision history.",
					inputSchema: z.object({
						path: z.string().min(1),
						content: z.string(),
						expectedVersion: z.number().int().min(0).optional().describe("0 requires new file"),
					}),
				},
				async ({ path, content, expectedVersion }) => {
					try {
						const safePath = await assertWritableWithQuota(path);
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
						const { meta, content } = await vault.readNoteText(safePath);
						if (expectedVersion !== undefined && meta.version !== expectedVersion) {
							throw new ConflictError(
								`Version mismatch for ${safePath}: expected ${expectedVersion}, actual ${meta.version}`,
								meta,
							);
						}

						let updated = content;
						let totalReplacements = 0;
						for (let i = 0; i < editList.length; i++) {
							const edit = editList[i];
							const useReplaceAll = edit.replaceAll ?? replaceAll ?? false;
							const occurrences = updated.split(edit.oldText).length - 1;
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
							updated = useReplaceAll
								? updated.split(edit.oldText).join(edit.newText)
								: updated.replace(edit.oldText, () => edit.newText);
							totalReplacements += useReplaceAll ? occurrences : 1;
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
						const safePath = await assertWritableWithQuota(path);
						const existing = await vault.getFileMeta(safePath);
						if (!existing || existing.deleted === 1) {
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

						const { meta, content } = await vault.readNoteText(safePath);
						if (expectedVersion !== undefined && meta.version !== expectedVersion) {
							throw new ConflictError(
								`Version mismatch for ${safePath}: expected ${expectedVersion}, actual ${meta.version}`,
								meta,
							);
						}
						const separator = content.length === 0 || content.endsWith("\n") ? "" : "\n";
						const res = await vault.putFile({
							path: safePath,
							data: `${content}${separator}${text}`,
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
						const safePath = await assertWritableWithQuota(path);
						const existing = await vault.getFileMeta(safePath);
						if (!existing || existing.deleted === 1) {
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

						const { meta, content } = await vault.readNoteText(safePath);
						if (expectedVersion !== undefined && meta.version !== expectedVersion) {
							throw new ConflictError(
								`Version mismatch for ${safePath}: expected ${expectedVersion}, actual ${meta.version}`,
								meta,
							);
						}
						const updated = prependAfterFrontmatter(content, text, afterFrontmatter ?? true);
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
						const { meta, content } = await vault.readNoteText(safePath);
						if (expectedVersion !== undefined && meta.version !== expectedVersion) {
							throw new ConflictError(
								`Version mismatch for ${safePath}: expected ${expectedVersion}, actual ${meta.version}`,
								meta,
							);
						}
						const updated = mergeFrontmatter(content, set);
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
					description: "Rename or move a note.",
					inputSchema: z.object({
						fromPath: z.string().min(1),
						toPath: z.string().min(1),
						expectedFromVersion: z.number().int().min(1).optional(),
					}),
				},
				async ({ fromPath, toPath, expectedFromVersion }) => {
					try {
						const safeFrom = await assertWritableWithQuota(fromPath);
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
					description: "Restore a note to an archived revision.",
					inputSchema: z.object({
						path: z.string().min(1),
						version: z.number().int().min(1),
					}),
				},
				async ({ path, version }) => {
					try {
						const safePath = await assertWritableWithQuota(path);
						const restored = await vault.restoreRevision({
							path: safePath,
							version,
							updatedBy: actor,
						});
						return mcpText(
							JSON.stringify({ restored: true, path: restored.path, newVersion: restored.version }),
						);
					} catch (err) {
						return formatError(err);
					}
				},
			);
		}

		return server;
	}

	return createMcpHandler(createServer, {
		route: "/mcp",
		authContext: { props },
	});
}
