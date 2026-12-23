import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { arrayBufferToBase64, sanitizeExtractedText } from "../vault/pdf.ts";
import type { VaultService } from "../vault/service.ts";
import {
	type FileRecord,
	guessContentType,
	isImagePath,
	isMcpProtectedPath,
	isOfficeDocPath,
	isPdfPath,
	isTextNotePath,
	normalizeVaultPath,
	NotFoundError,
} from "../vault/types.ts";
import { handleReadPdfTool, readOfficeDocMarkdown } from "./documents.ts";
import {
	AI_CONVERT_TIMEOUT_MS,
	assertReadablePath,
	binaryHintForPath,
	classifySafeToolError,
	formatError,
	formatLocalTimestamp,
	MAX_MCP_BATCH_TOTAL_BYTES,
	MAX_MCP_IMAGE_BYTES,
	MAX_MCP_TEXT_READ_BYTES,
	MCP_BATCH_CONCURRENCY,
	mcpJson,
	mcpJsonWithNote,
	mcpText,
	readOnlyToolMeta,
	sliceNoteLines,
	withTimeout,
} from "./helpers.ts";
import { renderVaultTree } from "./tree.ts";

const MAX_STATS_FOLDERS = 200;
const MAX_LIST_SCAN_ROWS = 5000;
const MAX_LIST_NOTES_OFFSET = 4000;

export function registerReadTools(
	server: McpServer,
	vault: VaultService,
	env: Env,
	vaultTimezone: string,
): void {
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
				const foldersTruncated = stats.folders.length > MAX_STATS_FOLDERS;
				const folders = foldersTruncated
					? stats.folders.slice(0, MAX_STATS_FOLDERS)
					: stats.folders;
				return mcpJson({
					...stats,
					folders,
					...(foldersTruncated
						? {
								foldersTruncated: true,
								totalFoldersCount: stats.folders.length,
							}
						: {}),
					timezone: vaultTimezone,
					recentFiles: stats.recentFiles.map((f) => ({
						...f,
						updatedAt: new Date(f.updatedAt).toISOString(),
						updatedAtLocal: formatLocalTimestamp(f.updatedAt, vaultTimezone),
					})),
				});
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
				const rawPaths = await vault.listFilePaths(prefix, MAX_LIST_SCAN_ROWS + 1);
				const truncated = rawPaths.length > MAX_LIST_SCAN_ROWS;
				const paths = truncated ? rawPaths.slice(0, MAX_LIST_SCAN_ROWS) : rawPaths;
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
				return mcpJsonWithNote(
					folders,
					truncated
						? `Note: Folder counts truncated at ${MAX_LIST_SCAN_ROWS} files; narrow with prefix.`
						: undefined,
				);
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
					.describe("Max folder depth to expand (relative to prefix when provided)"),
				collapseAttachments: z
					.boolean()
					.optional()
					.describe("Collapse attachment folders (default true)"),
				maxChars: z
					.number()
					.int()
					.min(1000)
					.max(100000)
					.optional()
					.describe("Optional max output character budget"),
			}),
		},
		async ({ prefix, maxDepth, collapseAttachments, maxChars }) => {
			try {
				const cleanPrefix = prefix ? prefix.trim().replace(/^[/\\]+|[/\\]+$/g, "") : undefined;
				const normalizedPrefix = cleanPrefix ? normalizeVaultPath(cleanPrefix) : undefined;
				const rawEntries = await vault.listTreeEntries(normalizedPrefix, MAX_LIST_SCAN_ROWS + 1);
				const truncated = rawEntries.length > MAX_LIST_SCAN_ROWS;
				const entries = truncated ? rawEntries.slice(0, MAX_LIST_SCAN_ROWS) : rawEntries;
				return mcpText(
					renderVaultTree(entries, {
						prefix: normalizedPrefix,
						maxDepth,
						collapseAttachments: collapseAttachments ?? true,
						timeZone: vaultTimezone,
						truncatedAtLimit: truncated ? MAX_LIST_SCAN_ROWS : undefined,
						maxChars,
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
				extension: z.string().optional().describe("Extension filter, e.g. '.md', '.pdf', '.docx'"),
				sortBy: z
					.enum(["updatedAt", "path"])
					.optional()
					.describe("'updatedAt' (default, newest first) or 'path'"),
				limit: z.number().int().min(1).max(1000).optional().describe("Max results (default 300)"),
				offset: z
					.number()
					.int()
					.min(0)
					.max(MAX_LIST_NOTES_OFFSET)
					.optional()
					.describe("Offset for pagination (default 0)"),
			}),
		},
		async ({ prefix, excludePrefixes, extension, sortBy, limit, offset }) => {
			try {
				const pageSize = limit ?? 300;
				const startOffset = offset ?? 0;
				const fetchLimit = Math.min(MAX_LIST_SCAN_ROWS + 1, startOffset + pageSize + 1);
				const files = await vault.listFiles({
					prefix,
					excludePrefixes,
					extension,
					includeDeleted: false,
					excludeProtected: true,
					sortBy: sortBy ?? "updatedAt",
					limit: fetchLimit,
				});
				const visible = files.filter((f) => !isMcpProtectedPath(f.path));
				const page = visible.slice(startOffset, startOffset + pageSize);
				const hasMore = visible.length > startOffset + pageSize;
				const formatted = page.map((f) => ({
					path: f.path,
					version: f.version,
					size: f.size,
					updatedAt: new Date(f.updated_at).toISOString(),
					updatedBy: f.updated_by,
				}));
				const nextOffset = startOffset + formatted.length;
				const moreNote = hasMore
					? nextOffset <= MAX_LIST_NOTES_OFFSET
						? `Note: Showing ${formatted.length} files (offset=${startOffset}); more files exist. Call list_notes with offset=${nextOffset} or narrow with prefix/extension.`
						: `Note: Showing ${formatted.length} files (offset=${startOffset}); more files exist beyond offset cap (${MAX_LIST_NOTES_OFFSET}). Narrow with prefix or extension.`
					: undefined;
				return mcpJsonWithNote(formatted, moreNote);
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
				const trimmedQuery = query.trim();
				if (!trimmedQuery) {
					return mcpText("query must not be empty or whitespace-only.", true);
				}
				const safeSinglePath = path ? assertReadablePath(path) : undefined;
				if (safeSinglePath && !isTextNotePath(safeSinglePath)) {
					const hint = isPdfPath(safeSinglePath)
						? "Use read_pdf with query to search inside this PDF."
						: (binaryHintForPath(safeSinglePath) ??
							"Only text notes (.md, .txt, .canvas, .json, .css, .yaml, .yml) can be searched directly.");
					return mcpText(`Cannot text-search non-text file "${safeSinglePath}". ${hint}`, true);
				}
				const effectiveLimit = limit ?? 20;
				const matches = await vault.searchNotes({
					query: trimmedQuery,
					path: safeSinglePath,
					prefix,
					contextLines,
					maxMatchesPerFile,
					limit: effectiveLimit,
				});
				const filtered = matches
					.filter((m) => !isMcpProtectedPath(m.path))
					.map((m) => ({
						...m,
						updatedAt: new Date(m.updatedAt).toISOString(),
					}));
				return mcpJsonWithNote(
					filtered,
					!safeSinglePath && filtered.length >= effectiveLimit
						? `Note: Reached file match limit (${effectiveLimit}); narrow with prefix or increase limit (max 50) for more matches.`
						: undefined,
				);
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
				"Read a note's text and version (also extracts Markdown from .docx/.xlsx/.xlsm/.xlsb/.xls/.odt/.ods). Supports optional 1-based startLine/endLine slicing and maxChars.",
			inputSchema: z.object({
				path: z.string().min(1),
				startLine: z.number().int().min(1).optional().describe("1-based start line"),
				endLine: z.number().int().min(1).optional().describe("1-based inclusive end line"),
				maxChars: z
					.number()
					.int()
					.min(1000)
					.max(500000)
					.optional()
					.describe("Optional max output character budget"),
				forceRefresh: z
					.boolean()
					.optional()
					.describe("For Office docs, bypass cached Markdown extraction (default false)"),
			}),
		},
		async ({ path, startLine, endLine, maxChars, forceRefresh }) => {
			try {
				const normalized = assertReadablePath(path);
				const hasSlice = startLine !== undefined || endLine !== undefined;
				if (!isTextNotePath(normalized)) {
					const meta = await vault.getFileMeta(normalized);
					if (!meta || meta.deleted === 1) {
						throw new NotFoundError(`File not found: ${normalized}`);
					}
					if (isOfficeDocPath(normalized)) {
						const dotIdx = meta.path.lastIndexOf(".");
						const convertedFrom = dotIdx >= 0 ? meta.path.slice(dotIdx).toLowerCase() : "";
						const { markdown, cached } = await readOfficeDocMarkdown(vault, env, meta, {
							forceRefresh,
						});
						const sliced = sliceNoteLines(markdown, { startLine, endLine, maxChars });
						const includeMeta = hasSlice || sliced.truncated;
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
							...(includeMeta
								? {
										truncated: sliced.truncated,
										...(sliced.totalLines !== undefined ? { totalLines: sliced.totalLines } : {}),
										totalChars: sliced.totalChars,
										...(sliced.startLine !== undefined ? { startLine: sliced.startLine } : {}),
										...(sliced.endLine !== undefined ? { endLine: sliced.endLine } : {}),
										...(sliced.outOfRange ? { outOfRange: true } : {}),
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
				const sliced = sliceNoteLines(content, { startLine, endLine, maxChars });
				const includeMeta = hasSlice || sliced.truncated;
				return mcpJson({
					path: meta.path,
					version: meta.version,
					sha256: meta.sha256,
					updatedAt: new Date(meta.updated_at).toISOString(),
					updatedBy: meta.updated_by,
					content: sliced.content,
					...(includeMeta
						? {
								truncated: sliced.truncated,
								...(sliced.totalLines !== undefined ? { totalLines: sliced.totalLines } : {}),
								totalChars: sliced.totalChars,
								...(sliced.startLine !== undefined ? { startLine: sliced.startLine } : {}),
								...(sliced.endLine !== undefined ? { endLine: sliced.endLine } : {}),
								...(sliced.outOfRange ? { outOfRange: true } : {}),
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
			const normalizedPerIndex: Array<string | null> = Array.from({ length: paths.length });
			const uniquePaths = new Set<string>();

			// Step 1a: Normalize paths first and collect unique targets for parallel metadata lookup.
			for (let i = 0; i < paths.length; i++) {
				const rawPath = paths[i];
				try {
					const normalized = assertReadablePath(rawPath);
					normalizedPerIndex[i] = normalized;
					uniquePaths.add(normalized);
				} catch (err) {
					const safeErr = classifySafeToolError(err, "Failed to read note");
					if (safeErr === "Failed to read note") {
						console.error(`read_notes_batch path error for ${rawPath}:`, err);
					}
					items[i] = { path: rawPath, error: safeErr };
					normalizedPerIndex[i] = null;
				}
			}

			// Step 1b: Fetch metadata for all unique paths in parallel.
			const metaMap = new Map<string, { meta: FileRecord | null } | { error: string }>();
			await Promise.all(
				[...uniquePaths].map(async (normalized) => {
					try {
						const meta = await vault.getFileMeta(normalized);
						metaMap.set(normalized, { meta });
					} catch (err) {
						const safeErr = classifySafeToolError(err, "Failed to read note");
						if (safeErr === "Failed to read note") {
							console.error(`read_notes_batch metadata error for ${normalized}:`, err);
						}
						metaMap.set(normalized, { error: safeErr });
					}
				}),
			);

			// Step 1c: Enforce cumulative response byte budget in caller order and deduplicate R2 reads.
			const indicesByPath = new Map<string, number[]>();
			const uniqueToRead: FileRecord[] = [];
			let budgetedBytes = 0;

			for (let i = 0; i < paths.length; i++) {
				const normalized = normalizedPerIndex[i];
				if (!normalized) continue;
				const lookup = metaMap.get(normalized);
				if (!lookup || "error" in lookup) {
					items[i] = { path: normalized, error: lookup?.error ?? "Failed to read note" };
					continue;
				}
				const meta = lookup.meta;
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
				const existingIndices = indicesByPath.get(meta.path);
				if (existingIndices) {
					existingIndices.push(i);
				} else {
					indicesByPath.set(meta.path, [i]);
					uniqueToRead.push(meta);
				}
			}

			// Step 2: Fetch each unique approved note once with bounded concurrency.
			for (let offset = 0; offset < uniqueToRead.length; offset += MCP_BATCH_CONCURRENCY) {
				const slice = uniqueToRead.slice(offset, offset + MCP_BATCH_CONCURRENCY);
				await Promise.all(
					slice.map(async (meta) => {
						const targetIndices = indicesByPath.get(meta.path) ?? [];
						try {
							const { meta: latestMeta, content } = await vault.readNoteText(meta.path, {
								maxBytes: MAX_MCP_TEXT_READ_BYTES,
							});
							const resultItem = {
								path: latestMeta.path,
								version: latestMeta.version,
								sha256: latestMeta.sha256,
								updatedAt: new Date(latestMeta.updated_at).toISOString(),
								updatedBy: latestMeta.updated_by,
								content,
							};
							for (const idx of targetIndices) {
								items[idx] = resultItem;
							}
						} catch (err) {
							const safeErr = classifySafeToolError(err, "Failed to read note");
							if (safeErr === "Failed to read note") {
								console.error(`read_notes_batch read error for ${meta.path}:`, err);
							}
							for (const idx of targetIndices) {
								items[idx] = { path: meta.path, error: safeErr };
							}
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
				const pageSize = limit ?? 20;
				const rawRevisions = await vault.listRevisions(normalized, pageSize + 1);
				const hasMore = rawRevisions.length > pageSize;
				const revisions = hasMore ? rawRevisions.slice(0, pageSize) : rawRevisions;
				return mcpJsonWithNote(
					revisions.map((r) => ({
						version: r.version,
						size: r.size,
						reason: r.reason,
						createdAt: new Date(r.created_at).toISOString(),
						createdBy: r.created_by,
					})),
					hasMore
						? `Note: Showing newest ${revisions.length} revisions; older revisions exist (pass higher limit up to 50).`
						: undefined,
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
			description:
				"Read archived text content of a specific revision (supports optional startLine/endLine/maxChars slicing).",
			inputSchema: z.object({
				path: z.string().min(1),
				version: z.number().int().min(1).describe("Version from list_revisions"),
				startLine: z.number().int().min(1).optional().describe("1-based start line"),
				endLine: z.number().int().min(1).optional().describe("1-based inclusive end line"),
				maxChars: z
					.number()
					.int()
					.min(1000)
					.max(500000)
					.optional()
					.describe("Optional max output character budget"),
			}),
		},
		async ({ path, version, startLine, endLine, maxChars }) => {
			try {
				const normalized = assertReadablePath(path);
				if (!isTextNotePath(normalized)) {
					return mcpText(`Cannot read binary revision content as text: ${normalized}`, true);
				}
				const { revision, content } = await vault.readRevisionText(normalized, version, {
					maxBytes: MAX_MCP_TEXT_READ_BYTES,
				});
				const sliced = sliceNoteLines(content, { startLine, endLine, maxChars });
				const hasSlice = startLine !== undefined || endLine !== undefined;
				const includeMeta = hasSlice || sliced.truncated;
				return mcpJson({
					path: revision.path,
					version: revision.version,
					sha256: revision.sha256,
					size: revision.size,
					reason: revision.reason,
					createdAt: new Date(revision.created_at).toISOString(),
					createdBy: revision.created_by,
					content: sliced.content,
					...(includeMeta
						? {
								truncated: sliced.truncated,
								...(sliced.totalLines !== undefined ? { totalLines: sliced.totalLines } : {}),
								totalChars: sliced.totalChars,
								...(sliced.startLine !== undefined ? { startLine: sliced.startLine } : {}),
								...(sliced.endLine !== undefined ? { endLine: sliced.endLine } : {}),
								...(sliced.outOfRange ? { outOfRange: true } : {}),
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
				if (object.size > MAX_MCP_IMAGE_BYTES) {
					await object.body?.cancel().catch(() => {});
					const actualMb = (object.size / (1024 * 1024)).toFixed(2);
					return mcpText(
						`Image "${normalized}" (${actualMb} MB) exceeds the 6 MB MCP image read limit.`,
						true,
					);
				}
				let bytes: ArrayBuffer | null = await object.arrayBuffer();
				const mimeType =
					meta.content_type && meta.content_type.startsWith("image/")
						? meta.content_type
						: guessContentType(normalized);

				const metaPayload: Record<string, unknown> = {
					path: meta.path,
					mimeType,
					size: object.size,
					version: meta.version,
					updatedAt: new Date(meta.updated_at).toISOString(),
				};

				// Run optional AI description BEFORE encoding base64 to minimize peak Worker RAM.
				if (includeAiDescription) {
					if (!env.AI) {
						metaPayload.aiDescriptionError = "Workers AI binding is not configured on this server.";
					} else {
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
				}

				const base64 = arrayBufferToBase64(bytes);
				bytes = null;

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
					.describe("1-based start page (default 1; also sets search start page)"),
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
						"Keyword or phrase to search across pages (honors startPage/endPage and returns nextSearchPage)",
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
					.describe("Bypass cached Markdown extraction and re-extract from PDF (default false)"),
			}),
		},
		(args) => handleReadPdfTool(vault, env, args),
	);
}
