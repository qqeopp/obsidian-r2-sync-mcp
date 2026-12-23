import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { mergeFrontmatter, prependAfterFrontmatter } from "../vault/frontmatter.ts";
import type { VaultService } from "../vault/service.ts";
import { ConflictError, NotFoundError, VaultPathError } from "../vault/types.ts";
import {
	assertTextWriteSize,
	assertWritableMarkdownPath,
	assertWritablePath,
	assertWritableTextPath,
	buildQuotaEnv,
	formatError,
	getUtf8ByteLength,
	MAX_MCP_TEXT_READ_BYTES,
	MAX_MCP_TEXT_WRITE_BYTES,
	mcpJson,
	mcpText,
	writeToolMeta,
} from "./helpers.ts";

export interface PatchEditSpec {
	oldText: string;
	newText: string;
	replaceAll?: boolean;
}

export type ApplyNoteEditsResult =
	| { ok: true; content: string; replacements: number }
	| { ok: false; error: string };

function countOccurrences(haystack: string, needle: string, stopAt?: number): number {
	if (!needle) return 0;
	let count = 0;
	let pos = 0;
	while (true) {
		const idx = haystack.indexOf(needle, pos);
		if (idx === -1) break;
		count++;
		if (stopAt !== undefined && count >= stopAt) break;
		pos = idx + needle.length;
	}
	return count;
}

/**
 * Pure atomic sequential patch engine using zero-allocation `indexOf` occurrence counting,
 * UTF-8 byte growth guards, and symmetric CRLF/LF preservation.
 */
export function applyNoteEdits(
	content: string,
	editList: ReadonlyArray<PatchEditSpec>,
	options: {
		safePath: string;
		hasBatch: boolean;
		defaultReplaceAll?: boolean;
		maxBytes?: number;
	},
): ApplyNoteEditsResult {
	const maxBytes = options.maxBytes ?? MAX_MCP_TEXT_WRITE_BYTES;
	const fileUsesCrlf = content.includes("\r\n");
	let updated = content;
	let currentBytes = getUtf8ByteLength(updated);
	let totalReplacements = 0;

	for (let i = 0; i < editList.length; i++) {
		const edit = editList[i];
		const useReplaceAll = edit.replaceAll ?? options.defaultReplaceAll ?? false;
		const stopAt = useReplaceAll ? undefined : 2;
		let effectiveOld = edit.oldText;
		let effectiveNew = edit.newText;

		let occurrences = countOccurrences(updated, effectiveOld, stopAt);

		// Match LF oldText against CRLF files seamlessly
		if (
			occurrences === 0 &&
			fileUsesCrlf &&
			effectiveOld.includes("\n") &&
			!effectiveOld.includes("\r\n")
		) {
			const crlfOld = effectiveOld.replace(/\n/g, "\r\n");
			const crlfOccurrences = countOccurrences(updated, crlfOld, stopAt);
			if (crlfOccurrences > 0) {
				effectiveOld = crlfOld;
				occurrences = crlfOccurrences;
			}
		}

		// Symmetric fallback: match CRLF oldText against LF files
		if (occurrences === 0 && !fileUsesCrlf && effectiveOld.includes("\r\n")) {
			const lfOld = effectiveOld.replace(/\r\n/g, "\n");
			const lfOccurrences = countOccurrences(updated, lfOld, stopAt);
			if (lfOccurrences > 0) {
				effectiveOld = lfOld;
				effectiveNew = effectiveNew.replace(/\r\n/g, "\n");
				occurrences = lfOccurrences;
			}
		}

		const prefix = options.hasBatch ? `edits[${i}] ` : "";
		if (occurrences === 0) {
			return { ok: false, error: `${prefix}oldText not found in ${options.safePath}` };
		}
		if (!useReplaceAll && occurrences > 1) {
			const totalFound = countOccurrences(updated, effectiveOld);
			return {
				ok: false,
				error: `${prefix}oldText matched ${totalFound} times in ${options.safePath}; provide more surrounding context or set replaceAll=true`,
			};
		}

		// Preserve file EOL even when oldText is single-line and newText is multi-line.
		if (fileUsesCrlf && effectiveNew.includes("\n")) {
			effectiveNew = effectiveNew.replace(/\r?\n/g, "\r\n");
		} else if (!fileUsesCrlf && effectiveNew.includes("\r\n")) {
			effectiveNew = effectiveNew.replace(/\r\n/g, "\n");
		}

		const replacedCount = useReplaceAll ? occurrences : 1;
		const deltaBytes =
			replacedCount * (getUtf8ByteLength(effectiveNew) - getUtf8ByteLength(effectiveOld));
		const projectedBytes = currentBytes + deltaBytes;
		if (projectedBytes > maxBytes) {
			throw new VaultPathError(
				`Patched note exceeds the MCP text write limit (max ${(maxBytes / (1024 * 1024)).toFixed(0)} MB).`,
			);
		}

		updated = useReplaceAll
			? updated.replaceAll(effectiveOld, () => effectiveNew)
			: updated.replace(effectiveOld, () => effectiveNew);
		currentBytes = projectedBytes;
		totalReplacements += replacedCount;
	}

	return { ok: true, content: updated, replacements: totalReplacements };
}

export function registerWriteTools(
	server: McpServer,
	vault: VaultService,
	env: Env,
	actor: string,
): void {
	const quotaEnv = buildQuotaEnv(env);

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
				return mcpJson({
					created: true,
					path: meta.path,
					version: meta.version,
					seq: meta.seq,
				});
			} catch (err) {
				return formatError(err);
			}
		},
	);

	server.registerTool(
		"update_note",
		{
			...writeToolMeta("Update Note", { destructive: true, idempotent: false }),
			description: "Overwrite an existing note (pass expectedVersion for optimistic locking).",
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
				return mcpJson({
					updated: !unchanged,
					unchanged,
					path: meta.path,
					version: meta.version,
					seq: meta.seq,
				});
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
				return mcpJson({
					created: !existed,
					updated: existed && !unchanged,
					unchanged,
					path: meta.path,
					version: meta.version,
					seq: meta.seq,
				});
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

				const editList = hasBatch ? edits : [{ oldText: oldText!, newText: newText!, replaceAll }];
				const safePath = assertWritableTextPath(path);
				const { meta, content } = await vault.readNoteText(safePath, {
					maxBytes: MAX_MCP_TEXT_READ_BYTES,
				});
				if (expectedVersion !== undefined && meta.version !== expectedVersion) {
					throw new ConflictError(
						`Version mismatch for ${safePath}: expected ${expectedVersion}, actual ${meta.version}`,
						meta,
					);
				}

				const applied = applyNoteEdits(content, editList, {
					safePath,
					hasBatch,
					defaultReplaceAll: replaceAll,
					maxBytes: MAX_MCP_TEXT_WRITE_BYTES,
				});
				if (!applied.ok) {
					return mcpText(applied.error, true);
				}

				const updatedBytes = assertTextWriteSize(applied.content, "Patched note");
				const growthBytes = Math.max(0, updatedBytes - meta.size);
				await vault.assertWithinR2Quota({ ...quotaEnv, incomingBytes: growthBytes });

				const res = await vault.putFile({
					path: safePath,
					data: applied.content,
					baseVersion: meta.version,
					updatedBy: actor,
				});
				return mcpJson({
					patched: !res.unchanged,
					unchanged: res.unchanged,
					editsApplied: editList.length,
					replacements: applied.replacements,
					path: res.meta.path,
					version: res.meta.version,
					seq: res.meta.seq,
				});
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
				let existingNote: {
					meta: Awaited<ReturnType<VaultService["readNoteText"]>>["meta"];
					content: string;
				} | null = null;
				try {
					existingNote = await vault.readNoteText(safePath, {
						maxBytes: MAX_MCP_TEXT_READ_BYTES,
					});
				} catch (readErr) {
					if (
						!(readErr instanceof NotFoundError) ||
						!readErr.message.startsWith("File not found:")
					) {
						throw readErr;
					}
				}

				if (!existingNote) {
					if (expectedVersion !== undefined) {
						const tombstone = await vault.getFileMeta(safePath);
						throw new ConflictError(
							`Version mismatch for ${safePath}: expected ${expectedVersion}, actual 0`,
							tombstone,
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
					return mcpJson({
						created: true,
						path: meta.path,
						version: meta.version,
						seq: meta.seq,
					});
				}

				const { meta, content } = existingNote;
				if (expectedVersion !== undefined && meta.version !== expectedVersion) {
					throw new ConflictError(
						`Version mismatch for ${safePath}: expected ${expectedVersion}, actual ${meta.version}`,
						meta,
					);
				}
				const fileEol = content.includes("\r\n") ? "\r\n" : "\n";
				const normalizedText =
					fileEol === "\r\n" && text.includes("\n") ? text.replace(/\r?\n/g, "\r\n") : text;
				const separator = content.length === 0 || content.endsWith("\n") ? "" : fileEol;
				const nextContent = `${content}${separator}${normalizedText}`;
				assertTextWriteSize(nextContent, "Note content");
				const res = await vault.putFile({
					path: safePath,
					data: nextContent,
					baseVersion: meta.version,
					updatedBy: actor,
				});
				return mcpJson({
					appended: true,
					path: res.meta.path,
					version: res.meta.version,
					seq: res.meta.seq,
				});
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
				let existingNote: {
					meta: Awaited<ReturnType<VaultService["readNoteText"]>>["meta"];
					content: string;
				} | null = null;
				try {
					existingNote = await vault.readNoteText(safePath, {
						maxBytes: MAX_MCP_TEXT_READ_BYTES,
					});
				} catch (readErr) {
					if (
						!(readErr instanceof NotFoundError) ||
						!readErr.message.startsWith("File not found:")
					) {
						throw readErr;
					}
				}

				if (!existingNote) {
					if (expectedVersion !== undefined) {
						const tombstone = await vault.getFileMeta(safePath);
						throw new ConflictError(
							`Version mismatch for ${safePath}: expected ${expectedVersion}, actual 0`,
							tombstone,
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
					return mcpJson({
						created: true,
						path: meta.path,
						version: meta.version,
						seq: meta.seq,
					});
				}

				const { meta, content } = existingNote;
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
				return mcpJson({
					prepended: true,
					path: res.meta.path,
					version: res.meta.version,
					seq: res.meta.seq,
				});
			} catch (err) {
				return formatError(err);
			}
		},
	);

	server.registerTool(
		"update_frontmatter",
		{
			...writeToolMeta("Update Frontmatter", { destructive: false, idempotent: true }),
			description:
				"Merge or delete YAML frontmatter fields on a .md note without rewriting the body.",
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
				const safePath = assertWritableMarkdownPath(path);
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
				await vault.assertWithinR2Quota({ ...quotaEnv, incomingBytes: growthBytes });
				const res = await vault.putFile({
					path: safePath,
					data: updated,
					baseVersion: meta.version,
					updatedBy: actor,
				});
				return mcpJson({
					updated: !res.unchanged,
					unchanged: res.unchanged,
					path: res.meta.path,
					version: res.meta.version,
					seq: res.meta.seq,
				});
			} catch (err) {
				return formatError(err);
			}
		},
	);

	server.registerTool(
		"move_note",
		{
			...writeToolMeta("Move or Rename Note", { destructive: true, idempotent: false }),
			description: "Rename or move a file (fails with Conflict if toPath already exists).",
			inputSchema: z.object({
				fromPath: z.string().min(1),
				toPath: z.string().min(1),
				expectedFromVersion: z.number().int().min(1).optional(),
			}),
		},
		async ({ fromPath, toPath, expectedFromVersion }) => {
			try {
				const safeFrom = assertWritablePath(fromPath);
				const safeTo = assertWritablePath(toPath);
				const moved = await vault.moveFile({
					fromPath: safeFrom,
					toPath: safeTo,
					expectedFromVersion,
					updatedBy: actor,
					quotaCheck: quotaEnv,
				});
				return mcpJson({
					moved: true,
					from: safeFrom,
					to: moved.to.path,
					version: moved.to.version,
					seq: moved.to.seq,
				});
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
				return mcpJson({
					deleted: !res.alreadyDeleted,
					alreadyDeleted: res.alreadyDeleted,
					path: safePath,
					version: res.meta?.version ?? 0,
					seq: res.meta?.seq ?? 0,
				});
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
				expectedVersion: z
					.number()
					.int()
					.min(1)
					.optional()
					.describe("Optional current file version for optimistic locking"),
			}),
		},
		async ({ path, version, expectedVersion }) => {
			try {
				const safePath = await assertWritableWithQuota(path, { requireText: false });
				if (expectedVersion !== undefined) {
					const current = await vault.getFileMeta(safePath);
					const actualVersion = current && current.deleted === 0 ? current.version : 0;
					if (actualVersion !== expectedVersion) {
						throw new ConflictError(
							`Version mismatch for ${safePath}: expected ${expectedVersion}, actual ${actualVersion}`,
							current,
						);
					}
				}
				const restored = await vault.restoreRevision({
					path: safePath,
					version,
					updatedBy: actor,
				});
				return mcpJson({
					restored: true,
					path: restored.path,
					newVersion: restored.version,
					seq: restored.seq,
				});
			} catch (err) {
				return formatError(err);
			}
		},
	);
}
