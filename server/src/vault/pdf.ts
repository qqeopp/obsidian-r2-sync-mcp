export interface ParsedPdfPage {
	page: number;
	content: string;
}

export interface ParsedPdfDocument {
	metadata: string;
	pages: ParsedPdfPage[];
}

const VIRTUAL_PAGE_CHARS = 12_000;
const MAX_METADATA_CHARS = 1500;

/**
 * Strips NUL and disallowed C0/DEL control characters while preserving tabs and newlines.
 */
export function sanitizeExtractedText(text: string): string {
	let out = "";
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (
			(code >= 0x00 && code <= 0x08) ||
			code === 0x0b ||
			code === 0x0c ||
			(code >= 0x0e && code <= 0x1f) ||
			code === 0x7f
		) {
			continue;
		}
		out += text[i];
	}
	return out;
}

/**
 * Truncates a string to at most `maxChars` UTF-16 code units without splitting
 * a surrogate pair (avoiding lone high surrogates).
 */
export function truncateUtf16Safe(text: string, maxChars: number): string {
	if (maxChars <= 0) return "";
	if (text.length <= maxChars) return text;
	let end = maxChars;
	const lastCode = text.charCodeAt(end - 1);
	if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
		end--;
	}
	return text.slice(0, end);
}

/**
 * Slices a string between `[start, end)` while adjusting boundaries so UTF-16
 * surrogate pairs are never split at either edge.
 */
function sliceUtf16Safe(text: string, start: number, end: number): string {
	let s = Math.max(0, Math.min(start, text.length));
	let e = Math.max(s, Math.min(end, text.length));
	if (s > 0 && s < text.length) {
		const firstCode = text.charCodeAt(s);
		if (firstCode >= 0xdc00 && firstCode <= 0xdfff) {
			s++;
		}
	}
	if (e > s && e < text.length) {
		const lastCode = text.charCodeAt(e - 1);
		if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
			e--;
		}
	}
	return text.slice(s, e);
}

function splitIntoVirtualPages(text: string, chunkChars = VIRTUAL_PAGE_CHARS): ParsedPdfPage[] {
	if (text.length <= chunkChars) {
		return [{ page: 1, content: text }];
	}
	const pages: ParsedPdfPage[] = [];
	let offset = 0;
	let pageNum = 1;
	while (offset < text.length) {
		let end = Math.min(text.length, offset + chunkChars);
		if (end < text.length) {
			const minBreak = offset + Math.floor(chunkChars * 0.6);
			const paraBreak = text.lastIndexOf("\n\n", end);
			const lineBreak = text.lastIndexOf("\n", end);
			if (paraBreak >= minBreak) {
				end = paraBreak;
			} else if (lineBreak >= minBreak) {
				end = lineBreak;
			} else if (end > offset) {
				const lastCode = text.charCodeAt(end - 1);
				if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
					end--;
				}
			}
		}
		if (end <= offset) {
			end = Math.min(text.length, offset + chunkChars);
		}
		const chunk = text.slice(offset, end).trim();
		if (chunk) {
			pages.push({ page: pageNum++, content: chunk });
		}
		offset = end;
		while (offset < text.length && (text[offset] === "\n" || text[offset] === " ")) {
			offset++;
		}
	}
	return pages;
}

export function parsePdfMarkdown(markdown: string): ParsedPdfDocument {
	const normalized = sanitizeExtractedText(markdown).replace(/\r\n/g, "\n");
	const headingRegex = /^###\s+Page\s+(\d+)\s*$/gim;
	const matches: Array<{ page: number; index: number; length: number }> = [];

	let match: RegExpExecArray | null;
	while ((match = headingRegex.exec(normalized)) !== null) {
		const page = Number(match[1]);
		if (Number.isInteger(page) && page >= 1) {
			matches.push({ page, index: match.index, length: match[0].length });
		}
	}

	if (matches.length === 0) {
		const trimmed = normalized.trim();
		return {
			metadata: "",
			pages: trimmed ? splitIntoVirtualPages(trimmed) : [],
		};
	}

	const metadata = normalized.slice(0, matches[0].index).trim();
	const pageMap = new Map<number, string[]>();
	for (let i = 0; i < matches.length; i++) {
		const current = matches[i];
		const bodyStart = current.index + current.length;
		const bodyEnd = i + 1 < matches.length ? matches[i + 1].index : normalized.length;
		const body = normalized.slice(bodyStart, bodyEnd).trim();
		const list = pageMap.get(current.page);
		if (list) {
			if (body) list.push(body);
		} else {
			pageMap.set(current.page, body ? [body] : []);
		}
	}

	const pages: ParsedPdfPage[] = [...pageMap.entries()]
		.sort((a, b) => a[0] - b[0])
		.map(([page, parts]) => ({ page, content: parts.join("\n\n") }));

	return { metadata, pages };
}

export function slicePdfPages(
	doc: ParsedPdfDocument,
	options?: { startPage?: number; endPage?: number; maxChars?: number; charOffset?: number },
): {
	totalPages: number;
	startPage: number;
	endPage: number;
	includedEndPage: number;
	truncated: boolean;
	nextPage: number | null;
	nextCharOffset?: number;
	metadata: string;
	content: string;
} {
	const sortedPages = [...doc.pages].sort((a, b) => a.page - b.page);
	const maxPageNumber = sortedPages.length > 0 ? sortedPages[sortedPages.length - 1].page : 0;
	const totalPages = maxPageNumber;
	const rawStart = options?.startPage ?? 1;
	const startPage = totalPages === 0 ? 1 : Math.max(1, Math.min(rawStart, totalPages));
	const requestedEnd = options?.endPage ?? totalPages;
	const clampedEnd = Math.min(totalPages, Math.max(startPage, requestedEnd));
	const maxChars = Math.max(1000, Math.min(options?.maxChars ?? 20000, 60000));
	const rawCharOffset = options?.charOffset ?? 0;
	const startCharOffset = Number.isInteger(rawCharOffset) && rawCharOffset > 0 ? rawCharOffset : 0;

	const metadataBudget = Math.min(MAX_METADATA_CHARS, Math.floor(maxChars * 0.25));
	let metadata = "";
	if (startPage === 1 && startCharOffset === 0 && doc.metadata) {
		metadata =
			doc.metadata.length > metadataBudget
				? `${truncateUtf16Safe(doc.metadata, metadataBudget)}\n... [metadata truncated]`
				: doc.metadata;
	}

	if (totalPages === 0) {
		return {
			totalPages: 0,
			startPage: 1,
			endPage: 0,
			includedEndPage: 0,
			truncated: false,
			nextPage: null,
			metadata,
			content: "",
		};
	}

	const contentBudget = Math.max(500, maxChars - metadata.length);
	const selected = sortedPages.filter((p) => p.page >= startPage && p.page <= clampedEnd);

	if (selected.length === 0) {
		const nextPresent = sortedPages.find((p) => p.page > clampedEnd)?.page ?? null;
		return {
			totalPages,
			startPage,
			endPage: clampedEnd,
			includedEndPage: clampedEnd,
			truncated: false,
			nextPage: nextPresent,
			metadata,
			content: "",
		};
	}

	const chunks: string[] = [];
	let totalLen = 0;
	let includedEndPage = startPage - 1;
	let truncated = false;
	let nextCharOffset: number | undefined;

	for (let i = 0; i < selected.length; i++) {
		const p = selected[i];
		const isFirst = i === 0;
		const effectiveOffset = isFirst && p.page === startPage ? startCharOffset : 0;
		const pageHeader =
			effectiveOffset > 0
				? `--- Page ${p.page} (from char ${effectiveOffset}) ---\n`
				: `--- Page ${p.page} ---\n`;
		const pageBody =
			effectiveOffset > 0
				? effectiveOffset < p.content.length
					? sliceUtf16Safe(p.content, effectiveOffset, p.content.length)
					: ""
				: p.content;
		const block = `${pageHeader}${pageBody}`;
		const separatorLen = chunks.length > 0 ? 2 : 0;

		if (chunks.length > 0 && totalLen + separatorLen + block.length > contentBudget) {
			truncated = true;
			break;
		}
		if (chunks.length === 0 && block.length > contentBudget) {
			const allowedBodyChars = Math.max(100, contentBudget - pageHeader.length);
			const clippedBody = truncateUtf16Safe(pageBody, allowedBodyChars);
			const nextOffset = effectiveOffset + clippedBody.length;
			const hasMoreInPage = nextOffset < p.content.length;
			chunks.push(
				hasMoreInPage
					? `${pageHeader}${clippedBody}\n... [page ${p.page} truncated at maxChars=${maxChars}; call read_pdf with startPage=${p.page}, charOffset=${nextOffset} to continue]`
					: `${pageHeader}${clippedBody}`,
			);
			totalLen = contentBudget;
			includedEndPage = p.page;
			truncated = hasMoreInPage;
			if (hasMoreInPage) {
				nextCharOffset = nextOffset;
			}
			break;
		}
		chunks.push(block);
		totalLen += separatorLen + block.length;
		includedEndPage = p.page;
	}

	const hasMoreRequested = includedEndPage < clampedEnd && nextCharOffset === undefined;
	const nextPresentPage =
		nextCharOffset !== undefined
			? includedEndPage
			: (sortedPages.find((p) => p.page > includedEndPage)?.page ?? null);
	const finalTruncated = truncated || hasMoreRequested;

	return {
		totalPages,
		startPage,
		endPage: clampedEnd,
		includedEndPage,
		truncated: finalTruncated,
		nextPage: nextPresentPage,
		...(nextCharOffset !== undefined ? { nextCharOffset } : {}),
		metadata,
		content: chunks.join("\n\n"),
	};
}

export function searchPdfPages(
	doc: ParsedPdfDocument,
	query: string,
	limit = 15,
): Array<{ page: number; matches: number; snippet: string }> {
	const q = query.trim();
	if (!q) return [];
	const qLower = q.toLowerCase();
	const safeLimit = Math.max(1, Math.min(limit, 50));
	const hits: Array<{ page: number; matches: number; snippet: string }> = [];

	for (const p of doc.pages) {
		const text = p.content;
		const lower = text.toLowerCase();
		let idx = lower.indexOf(qLower);
		if (idx === -1) continue;

		const firstIdx = idx;
		let count = 0;
		while (idx !== -1) {
			count++;
			idx = lower.indexOf(qLower, idx + qLower.length);
		}

		const start = Math.max(0, firstIdx - 80);
		const end = Math.min(text.length, firstIdx + q.length + 140);
		const rawSnippet = sliceUtf16Safe(text, start, end).replace(/\s+/g, " ").trim();
		const snippet = `${start > 0 ? "..." : ""}${rawSnippet}${end < text.length ? "..." : ""}`;

		hits.push({ page: p.page, matches: count, snippet });
		if (hits.length >= safeLimit) break;
	}

	return hits;
}

export function arrayBufferToBase64(buffer: ArrayBuffer): string {
	const bytes = new Uint8Array(buffer);
	const CHUNK_SIZE = 0x8000;
	const parts: string[] = [];
	for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
		const slice = bytes.subarray(i, Math.min(i + CHUNK_SIZE, bytes.length));
		parts.push(String.fromCharCode(...slice));
	}
	return btoa(parts.join(""));
}
