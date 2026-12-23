import {
	formatPdfDocumentMarkdown,
	inspectAndExtractOrSearchPdf,
	type ParsedPdfDocument,
	type PdfPageSearchMatch,
	parsePdfMarkdown,
	type RangeBudgetReason,
	sanitizeExtractedText,
	searchPdfPagesWindow,
	type SlicedPdfPagesResult,
	slicePdfPages,
	truncateUtf16Safe,
} from "../vault/pdf.ts";
import type { VaultService } from "../vault/service.ts";
import {
	type FileRecord,
	guessContentType,
	isPdfPath,
	NotFoundError,
	VaultPathError,
} from "../vault/types.ts";
import {
	AI_CONVERT_TIMEOUT_MS,
	assertReadablePath,
	classifyAiConversionError,
	classifyPdfExtractionError,
	formatError,
	LARGE_PDF_LOCK_THRESHOLD_BYTES,
	MAX_EXTRACTED_MARKDOWN_BYTES,
	MAX_EXTRACTED_MARKDOWN_CHARS,
	MAX_PDF_AI_CONVERT_BYTES,
	MAX_PDF_DIRECT_EXTRACT_BYTES,
	MAX_PDF_FULL_CACHE_PAGES,
	MAX_PDF_RANGE_EXTRACT_BYTES,
	MIN_CACHEABLE_EXTRACTED_CHARS,
	mcpText,
	PDF_FULL_CACHE_SKIP_THRESHOLD_BYTES,
	PDF_PARSE_TIMEOUT_MS,
	textEncoder,
	withAbortableTimeout,
	withLargePdfLock,
	withTimeout,
} from "./helpers.ts";

async function readBoundedCachedMarkdown(
	env: Env,
	cacheKey: string,
	maxBytes = MAX_EXTRACTED_MARKDOWN_BYTES,
): Promise<string | null> {
	const obj = await env.VAULT_BUCKET.get(cacheKey);
	if (!obj) return null;
	if (obj.size > maxBytes) {
		await obj.body?.cancel().catch(() => {});
		throw new VaultPathError(
			`Cached extracted Markdown (${(obj.size / (1024 * 1024)).toFixed(1)} MB) exceeds the edge read limit (max ${(maxBytes / (1024 * 1024)).toFixed(0)} MB).`,
		);
	}
	const text = await obj.text();
	if (text.trim().length === 0) return null;
	return sanitizeExtractedText(text);
}

function clampExtractedMarkdown(markdown: string, label: string): string {
	const clean = sanitizeExtractedText(markdown);
	if (clean.length <= MAX_EXTRACTED_MARKDOWN_CHARS) {
		return clean;
	}
	const suffix = `\n\n... [${label} truncated at ${MAX_EXTRACTED_MARKDOWN_CHARS} chars to stay within Worker memory limits.]`;
	return `${truncateUtf16Safe(clean, MAX_EXTRACTED_MARKDOWN_CHARS - suffix.length)}${suffix}`;
}

export async function readOfficeDocMarkdown(
	vault: VaultService,
	env: Env,
	meta: FileRecord,
	options?: { forceRefresh?: boolean },
): Promise<{ markdown: string; cached: boolean }> {
	const cacheKey = `_cache/doc-md/${meta.sha256.toLowerCase()}.md`;
	if (!options?.forceRefresh) {
		const existing = await readBoundedCachedMarkdown(env, cacheKey);
		if (existing !== null) {
			return { markdown: existing, cached: true };
		}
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
	if (object.size > MAX_PDF_AI_CONVERT_BYTES) {
		await object.body?.cancel().catch(() => {});
		const actualMb = (object.size / (1024 * 1024)).toFixed(1);
		throw new VaultPathError(
			`Document "${meta.path}" (${actualMb} MB) exceeds the edge conversion limit (max 10 MB).`,
		);
	}
	const rawBlob = await object.blob();
	const basename = meta.path.slice(meta.path.lastIndexOf("/") + 1);
	const mimeType =
		meta.content_type && meta.content_type !== "application/octet-stream"
			? meta.content_type
			: guessContentType(meta.path);
	const typedBlob = rawBlob.type === mimeType ? rawBlob : rawBlob.slice(0, rawBlob.size, mimeType);

	let markdown: string;
	try {
		const converted = await withTimeout(
			env.AI.toMarkdown({
				name: basename,
				blob: typedBlob,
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
		markdown = clampExtractedMarkdown(converted.data, "Document conversion");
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

function logPdfMetric(fields: Record<string, unknown>): void {
	console.log(
		JSON.stringify({
			event: "mcp_tool",
			tool: "read_pdf",
			...fields,
		}),
	);
}

function buildPdfSearchResponse(params: {
	meta: FileRecord;
	totalPages: number;
	cached: boolean;
	extractor: string;
	query: string;
	searchedStartPage: number;
	searchedEndPage: number;
	nextSearchPage: number | null;
	matches: PdfPageSearchMatch[];
	truncated?: boolean;
	outOfRange?: boolean;
	rangeRequests?: number;
	rangeBytes?: number;
	rangeBudgetReached?: boolean;
	rangeBudgetReason?: RangeBudgetReason;
	warning?: string;
	startedAt: number;
}) {
	const payload = JSON.stringify({
		path: params.meta.path,
		version: params.meta.version,
		size: params.meta.size,
		totalPages: params.totalPages,
		cached: params.cached,
		extractor: params.extractor,
		query: params.query,
		searchedStartPage: params.searchedStartPage,
		searchedEndPage: params.searchedEndPage,
		nextSearchPage: params.nextSearchPage,
		...(params.truncated ? { truncated: true } : {}),
		...(params.outOfRange ? { outOfRange: true } : {}),
		...(params.rangeBudgetReached !== undefined
			? { rangeBudgetReached: params.rangeBudgetReached }
			: {}),
		...(params.rangeBudgetReason ? { rangeBudgetReason: params.rangeBudgetReason } : {}),
		matchCount: params.matches.length,
		matches: params.matches,
		...(params.warning ? { warning: params.warning } : {}),
	});
	logPdfMetric({
		mode: "search",
		extractor: params.extractor,
		status: "ok",
		cached: params.cached,
		...(params.rangeRequests !== undefined ? { rangeRequests: params.rangeRequests } : {}),
		...(params.rangeBytes !== undefined ? { rangeBytes: params.rangeBytes } : {}),
		...(params.rangeBudgetReached !== undefined
			? { rangeBudgetReached: params.rangeBudgetReached }
			: {}),
		...(params.rangeBudgetReason ? { rangeBudgetReason: params.rangeBudgetReason } : {}),
		payloadBytes: textEncoder.encode(payload).byteLength,
		durationMs: Date.now() - params.startedAt,
	});
	return mcpText(payload);
}

function buildPdfSliceResponse(params: {
	meta: FileRecord;
	cached: boolean;
	extractor: string;
	sliced: SlicedPdfPagesResult;
	rangeRequests?: number;
	rangeBytes?: number;
	rangeBudgetReached?: boolean;
	rangeBudgetReason?: RangeBudgetReason;
	warning?: string;
	startedAt: number;
}) {
	const payload = JSON.stringify({
		path: params.meta.path,
		version: params.meta.version,
		size: params.meta.size,
		cached: params.cached,
		extractor: params.extractor,
		...(params.rangeBudgetReached !== undefined
			? { rangeBudgetReached: params.rangeBudgetReached }
			: {}),
		...(params.rangeBudgetReason ? { rangeBudgetReason: params.rangeBudgetReason } : {}),
		...params.sliced,
		...(params.warning ? { warning: params.warning } : {}),
	});
	logPdfMetric({
		mode: "slice",
		extractor: params.extractor,
		status: "ok",
		cached: params.cached,
		truncated: params.sliced.truncated,
		...(params.rangeRequests !== undefined ? { rangeRequests: params.rangeRequests } : {}),
		...(params.rangeBytes !== undefined ? { rangeBytes: params.rangeBytes } : {}),
		...(params.rangeBudgetReached !== undefined
			? { rangeBudgetReached: params.rangeBudgetReached }
			: {}),
		...(params.rangeBudgetReason ? { rangeBudgetReason: params.rangeBudgetReason } : {}),
		payloadBytes: textEncoder.encode(payload).byteLength,
		durationMs: Date.now() - params.startedAt,
	});
	return mcpText(payload);
}

export interface ReadPdfToolArgs {
	path: string;
	startPage?: number;
	endPage?: number;
	charOffset?: number;
	query?: string;
	maxChars?: number;
	forceRefresh?: boolean;
}

export async function handleReadPdfTool(vault: VaultService, env: Env, args: ReadPdfToolArgs) {
	const { path, startPage, endPage, charOffset, query, maxChars, forceRefresh } = args;
	const startedAt = Date.now();
	let cached = false;
	let extractor = "cache";
	try {
		const normalized = assertReadablePath(path);
		if (!isPdfPath(normalized)) {
			return mcpText(`File "${normalized}" is not a .pdf document.`, true);
		}
		const trimmedQuery = query !== undefined ? query.trim() : undefined;
		if (query !== undefined && trimmedQuery === "") {
			return mcpText("query must not be empty or whitespace-only.", true);
		}
		if (startPage !== undefined && endPage !== undefined && endPage < startPage) {
			return mcpText(
				`endPage (${endPage}) must be greater than or equal to startPage (${startPage}).`,
				true,
			);
		}

		const meta = await vault.getFileMeta(normalized);
		if (!meta || meta.deleted === 1) {
			throw new NotFoundError(`File not found: ${normalized}`);
		}

		const sizeMb = (meta.size / (1024 * 1024)).toFixed(1);
		const cacheKey = `_cache/pdf-md/${meta.sha256.toLowerCase()}.md`;
		let markdown = forceRefresh ? null : await readBoundedCachedMarkdown(env, cacheKey);
		cached = markdown !== null;

		let parsedDoc: ParsedPdfDocument | null = null;

		if (markdown === null) {
			if (meta.size > MAX_PDF_RANGE_EXTRACT_BYTES) {
				logPdfMetric({
					status: "rejected_size",
					cached: false,
					sizeBytes: meta.size,
					durationMs: Date.now() - startedAt,
				});
				return mcpText(
					`PDF "${normalized}" (${sizeMb} MB) exceeds the edge PDF extraction limit (max 50 MB). Split the PDF into smaller chapter files or summarize key chapters into Markdown notes in Obsidian.`,
					true,
				);
			}

			const needsLock = meta.size > LARGE_PDF_LOCK_THRESHOLD_BYTES;

			// Tier 2 (16-50 MB): stream only needed pages via R2 byte-range requests.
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
													throw new NotFoundError(`PDF object missing in R2: ${normalized}`);
												}
												return obj.arrayBuffer();
											},
										},
									},
									{
										query: trimmedQuery,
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
					if (pdfErr instanceof NotFoundError || pdfErr instanceof VaultPathError) throw pdfErr;
					console.warn(`PDF.js range extraction failed for ${normalized}:`, pdfErr);
					logPdfMetric({
						extractor,
						status: "error",
						cached: false,
						sizeBytes: meta.size,
						durationMs: Date.now() - startedAt,
					});
					return mcpText(classifyPdfExtractionError(pdfErr, normalized, sizeMb), true);
				}

				if (rangeResult.kind === "searched") {
					const sr = rangeResult.result;
					const budgetLabel =
						sr.rangeBudgetReason === "bytes"
							? "the 8 MB range byte budget (large embedded fonts or media streams)"
							: "the range chunk budget";
					if (sr.searchedEndPage < sr.searchedStartPage && sr.rangeBudgetReached) {
						const guidance =
							sr.totalPages === 0
								? "The PDF header/XRef/font tables alone exceeded the edge range budget. Split the PDF into smaller files."
								: `Retry with a narrower page window (e.g. startPage=${startPage ?? 1}, endPage=${(startPage ?? 1) + 4}).`;
						return mcpText(
							`PDF "${normalized}" (${sizeMb} MB) exceeded ${budgetLabel} for this search. ${guidance}`,
							true,
						);
					}
					const warnings: string[] = [];
					if (sr.outOfRange) {
						warnings.push(
							`startPage (${sr.searchedStartPage}) exceeds totalPages (${sr.totalPages}).`,
						);
					}
					if (sr.rangeBudgetReached) {
						warnings.push(
							sr.nextSearchPage !== null
								? `Search stopped early at page ${sr.searchedEndPage} due to ${budgetLabel}; continue with startPage=${sr.nextSearchPage}.`
								: `Search stopped early due to ${budgetLabel}; retry with a narrower page window.`,
						);
					}
					if (
						!sr.outOfRange &&
						sr.searchedEndPage >= sr.searchedStartPage &&
						sr.extractedCharsInWindow < 30
					) {
						warnings.push(
							"Extracted text in the searched page window is nearly empty; this PDF may be a scanned image-only document without an embedded text layer.",
						);
					}
					return buildPdfSearchResponse({
						meta,
						totalPages: sr.totalPages,
						cached: false,
						extractor,
						query: trimmedQuery!,
						searchedStartPage: sr.searchedStartPage,
						searchedEndPage: sr.searchedEndPage,
						nextSearchPage: sr.nextSearchPage,
						matches: sr.matches,
						truncated: sr.truncated,
						outOfRange: sr.outOfRange,
						rangeRequests: sr.rangeRequests,
						rangeBytes: sr.rangeBytes,
						rangeBudgetReached: sr.rangeBudgetReached,
						rangeBudgetReason: sr.rangeBudgetReason,
						warning: warnings.length > 0 ? warnings.join(" ") : undefined,
						startedAt,
					});
				}

				const er = rangeResult.result;
				const extractBudgetLabel =
					er.rangeBudgetReason === "bytes"
						? "the 8 MB range byte budget (large embedded fonts or media streams)"
						: "the range chunk budget";
				if (er.pages.length === 0 && er.rangeBudgetReached) {
					const guidance =
						er.totalPages === 0
							? "The PDF header/XRef/font tables alone exceeded the edge range budget. Split the PDF into smaller files."
							: `Retry with a narrower page range (e.g. startPage=${startPage ?? 1}, endPage=${(startPage ?? 1) + 4}).`;
					return mcpText(
						`PDF "${normalized}" (${sizeMb} MB) exceeded ${extractBudgetLabel} for this request. ${guidance}`,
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
				if (sliced.outOfRange) {
					warnings.push(
						`startPage (${sliced.startPage}) exceeds totalPages (${sliced.totalPages}).`,
					);
				}
				if (er.rangeBudgetReached) {
					warnings.push(
						sliced.nextPage !== null
							? `Extraction stopped early at page ${sliced.includedEndPage} due to ${extractBudgetLabel}; continue with startPage=${sliced.nextPage}.`
							: `Extraction stopped early due to ${extractBudgetLabel}; retry with a narrower page range.`,
					);
				}
				if (!sliced.outOfRange && extractedChars < 30) {
					warnings.push(
						"Extracted text in the requested page range is nearly empty; these pages may be scanned images without an embedded text layer.",
					);
				}
				return buildPdfSliceResponse({
					meta,
					cached: false,
					extractor,
					sliced,
					rangeRequests: er.rangeRequests,
					rangeBytes: er.rangeBytes,
					rangeBudgetReached: er.rangeBudgetReached,
					rangeBudgetReason: er.rangeBudgetReason,
					warning: warnings.length > 0 ? warnings.join(" ") : undefined,
					startedAt,
				});
			}

			// Tier 1 (<= 16 MB): single R2 read + PDF.js extraction.
			// Skip full-document extraction when an explicit narrow slice is requested on an >8 MB PDF.
			const hasExplicitNarrowRange =
				!trimmedQuery && (startPage !== undefined || endPage !== undefined);
			const extractAllIfPagesAtMost =
				meta.size > PDF_FULL_CACHE_SKIP_THRESHOLD_BYTES && hasExplicitNarrowRange
					? undefined
					: MAX_PDF_FULL_CACHE_PAGES;

			const pdfOutcome = await withLargePdfLock(needsLock, async () => {
				const { object } = await vault.readFile(normalized);
				if (object.size > MAX_PDF_DIRECT_EXTRACT_BYTES) {
					await object.body?.cancel().catch(() => {});
					throw new VaultPathError(
						`PDF "${normalized}" (${(object.size / (1024 * 1024)).toFixed(1)} MB) exceeds direct extraction buffer limit.`,
					);
				}
				// Release references immediately after transferring to PDF.js (which transfers/detaches data.buffer).
				let pdfBytes: Uint8Array | null = new Uint8Array(await object.arrayBuffer());
				let pdfJsFailure: unknown = null;
				let directParsed: Awaited<ReturnType<typeof inspectAndExtractOrSearchPdf>> | null = null;
				try {
					const dataForParse = pdfBytes;
					pdfBytes = null;
					directParsed = await withAbortableTimeout(
						(signal) =>
							inspectAndExtractOrSearchPdf(
								{ data: dataForParse },
								{
									query: trimmedQuery,
									startPage,
									endPage,
									maxChars,
									charOffset,
									extractAllIfPagesAtMost,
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
				return { directParsed, pdfJsFailure };
			});

			const { directParsed, pdfJsFailure } = pdfOutcome;

			// Long or explicitly sliced PDF in direct buffer: return on-demand search or page slice without caching all pages.
			if (directParsed && directParsed.kind === "searched") {
				extractor = "pdfjs-slice";
				const sr = directParsed.result;
				const warnings: string[] = [];
				if (sr.outOfRange) {
					warnings.push(
						`startPage (${sr.searchedStartPage}) exceeds totalPages (${sr.totalPages}).`,
					);
				}
				if (
					!sr.outOfRange &&
					sr.searchedEndPage >= sr.searchedStartPage &&
					sr.extractedCharsInWindow < 30
				) {
					warnings.push(
						"Extracted text in the searched page window is nearly empty; this PDF may be a scanned image-only document without an embedded text layer.",
					);
				}
				return buildPdfSearchResponse({
					meta,
					totalPages: sr.totalPages,
					cached: false,
					extractor,
					query: trimmedQuery!,
					searchedStartPage: sr.searchedStartPage,
					searchedEndPage: sr.searchedEndPage,
					nextSearchPage: sr.nextSearchPage,
					matches: sr.matches,
					truncated: sr.truncated,
					outOfRange: sr.outOfRange,
					warning: warnings.length > 0 ? warnings.join(" ") : undefined,
					startedAt,
				});
			}

			if (
				directParsed &&
				directParsed.kind === "extracted" &&
				!directParsed.result.fullDocumentExtracted
			) {
				extractor = "pdfjs-slice";
				const er = directParsed.result;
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
				if (sliced.outOfRange) {
					warnings.push(
						`startPage (${sliced.startPage}) exceeds totalPages (${sliced.totalPages}).`,
					);
				}
				if (!sliced.outOfRange && extractedChars < 30) {
					warnings.push(
						"Extracted text in the requested page range is nearly empty; these pages may be scanned images without an embedded text layer.",
					);
				}
				return buildPdfSliceResponse({
					meta,
					cached: false,
					extractor,
					sliced,
					warning: warnings.length > 0 ? warnings.join(" ") : undefined,
					startedAt,
				});
			}

			let pdfJsNonWsChars = 0;
			let usedExtractor = "pdfjs";
			if (directParsed && directParsed.kind === "extracted") {
				parsedDoc = {
					metadata: directParsed.result.metadata,
					pages: directParsed.result.pages,
				};
				pdfJsNonWsChars = directParsed.result.pages.reduce(
					(sum, p) => sum + p.content.replace(/\s+/g, "").length,
					0,
				);
				markdown = clampExtractedMarkdown(formatPdfDocumentMarkdown(parsedDoc), "PDF extraction");
			}

			// Fallback to Workers AI toMarkdown OUTSIDE withLargePdfLock, re-reading fresh bytes from R2
			// so we never pass a detached ArrayBuffer transferred to PDF.js.
			const shouldFallbackToAi =
				(pdfJsFailure !== null || pdfJsNonWsChars < 30) &&
				meta.size <= MAX_PDF_AI_CONVERT_BYTES &&
				Boolean(env.AI);

			if (shouldFallbackToAi && env.AI) {
				const basename = normalized.slice(normalized.lastIndexOf("/") + 1);
				try {
					const { object: aiObj } = await vault.readFile(normalized);
					if (aiObj.size > MAX_PDF_AI_CONVERT_BYTES) {
						await aiObj.body?.cancel().catch(() => {});
						throw new Error("PDF exceeds 10 MB Workers AI conversion limit");
					}
					const rawBlob = await aiObj.blob();
					const pdfBlob =
						rawBlob.type === "application/pdf"
							? rawBlob
							: rawBlob.slice(0, rawBlob.size, "application/pdf");

					const converted = await withTimeout(
						env.AI.toMarkdown({
							name: basename,
							blob: pdfBlob,
						}),
						AI_CONVERT_TIMEOUT_MS,
						`PDF extraction (${normalized})`,
					);
					if (converted.format === "error") {
						console.warn(`Workers AI PDF fallback failed for ${normalized}:`, converted.error);
						if (pdfJsFailure !== null) {
							logPdfMetric({
								extractor: "workers-ai",
								status: "error",
								cached: false,
								sizeBytes: meta.size,
								durationMs: Date.now() - startedAt,
							});
							return mcpText(
								classifyAiConversionError(converted.error, normalized, sizeMb, "PDF"),
								true,
							);
						}
					} else if (typeof converted.data === "string") {
						const aiMd = clampExtractedMarkdown(converted.data, "PDF extraction");
						const aiNonWs = aiMd.replace(/\s+/g, "").length;
						if (pdfJsFailure !== null || aiNonWs > pdfJsNonWsChars) {
							markdown = aiMd;
							parsedDoc = null; // Re-parse AI-produced Markdown
							usedExtractor = "workers-ai";
						}
					}
				} catch (aiErr) {
					console.warn(`Workers AI PDF fallback error for ${normalized}:`, aiErr);
					if (pdfJsFailure !== null) {
						logPdfMetric({
							extractor: "workers-ai",
							status: "error",
							cached: false,
							sizeBytes: meta.size,
							durationMs: Date.now() - startedAt,
						});
						return mcpText(classifyAiConversionError(aiErr, normalized, sizeMb, "PDF"), true);
					}
				}
			} else if (pdfJsFailure !== null) {
				logPdfMetric({
					extractor: "pdfjs",
					status: "error",
					cached: false,
					sizeBytes: meta.size,
					durationMs: Date.now() - startedAt,
				});
				return mcpText(classifyPdfExtractionError(pdfJsFailure, normalized, sizeMb), true);
			}

			markdown = markdown ?? "";
			extractor = usedExtractor;

			const nonWsChars = markdown.replace(/\s+/g, "").length;
			if (nonWsChars >= MIN_CACHEABLE_EXTRACTED_CHARS) {
				await vault
					.putCachedPdfMarkdown(meta.sha256, markdown)
					.catch((cacheErr) => console.warn("PDF Markdown cache write failed:", cacheErr));
			}
		}

		// Reuse in-memory parsedDoc when freshly extracted by PDF.js (avoid round-tripping format -> parse).
		const parsed = parsedDoc ?? parsePdfMarkdown(markdown);
		const extractedChars = parsed.pages.reduce(
			(sum, p) => sum + p.content.replace(/\s+/g, "").length,
			0,
		);
		const scannedWarning =
			extractedChars < 30
				? "Extracted text is nearly empty; this PDF is likely a scanned image-only document without an embedded text layer."
				: undefined;

		if (trimmedQuery) {
			const searchWin = searchPdfPagesWindow(parsed, trimmedQuery, {
				startPage,
				endPage,
				limit: 20,
			});
			const warnings: string[] = [];
			if (searchWin.outOfRange) {
				warnings.push(
					`startPage (${searchWin.searchedStartPage}) exceeds totalPages (${searchWin.totalPages}).`,
				);
			}
			if (scannedWarning && !searchWin.outOfRange) {
				warnings.push(scannedWarning);
			}
			return buildPdfSearchResponse({
				meta,
				totalPages: searchWin.totalPages,
				cached,
				extractor,
				query: trimmedQuery,
				searchedStartPage: searchWin.searchedStartPage,
				searchedEndPage: searchWin.searchedEndPage,
				nextSearchPage: searchWin.nextSearchPage,
				matches: searchWin.matches,
				truncated: searchWin.truncated,
				outOfRange: searchWin.outOfRange,
				warning: warnings.length > 0 ? warnings.join(" ") : undefined,
				startedAt,
			});
		}

		const sliced = slicePdfPages(parsed, { startPage, endPage, maxChars, charOffset });
		const warnings: string[] = [];
		if (sliced.outOfRange) {
			warnings.push(`startPage (${sliced.startPage}) exceeds totalPages (${sliced.totalPages}).`);
		}
		if (scannedWarning && !sliced.outOfRange) {
			warnings.push(scannedWarning);
		}
		return buildPdfSliceResponse({
			meta,
			cached,
			extractor,
			sliced,
			warning: warnings.length > 0 ? warnings.join(" ") : undefined,
			startedAt,
		});
	} catch (err) {
		logPdfMetric({
			extractor,
			status: "error",
			cached,
			durationMs: Date.now() - startedAt,
		});
		return formatError(err);
	}
}
