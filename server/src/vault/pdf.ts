export interface ParsedPdfPage {
	page: number;
	content: string;
}

export interface ParsedPdfDocument {
	metadata: string;
	pages: ParsedPdfPage[];
}

export function parsePdfMarkdown(markdown: string): ParsedPdfDocument {
	const normalized = markdown.replace(/\r\n/g, "\n");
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
			pages: trimmed ? [{ page: 1, content: trimmed }] : [],
		};
	}

	const metadata = normalized.slice(0, matches[0].index).trim();
	const pages: ParsedPdfPage[] = [];
	for (let i = 0; i < matches.length; i++) {
		const current = matches[i];
		const bodyStart = current.index + current.length;
		const bodyEnd = i + 1 < matches.length ? matches[i + 1].index : normalized.length;
		pages.push({
			page: current.page,
			content: normalized.slice(bodyStart, bodyEnd).trim(),
		});
	}

	return { metadata, pages };
}

export function slicePdfPages(
	doc: ParsedPdfDocument,
	options?: { startPage?: number; endPage?: number; maxChars?: number },
): {
	totalPages: number;
	startPage: number;
	endPage: number;
	includedEndPage: number;
	truncated: boolean;
	nextPage: number | null;
	metadata: string;
	content: string;
} {
	const totalPages = doc.pages.length;
	const rawStart = options?.startPage ?? 1;
	const startPage = totalPages === 0 ? 1 : Math.max(1, Math.min(rawStart, totalPages));
	const defaultEnd = startPage + 9;
	const requestedEnd = options?.endPage ?? defaultEnd;
	const clampedEnd = Math.min(
		totalPages,
		Math.max(startPage, Math.min(requestedEnd, startPage + 29)),
	);
	const maxChars = Math.max(1000, Math.min(options?.maxChars ?? 20000, 60000));

	if (totalPages === 0) {
		return {
			totalPages: 0,
			startPage: 1,
			endPage: 0,
			includedEndPage: 0,
			truncated: false,
			nextPage: null,
			metadata: doc.metadata,
			content: "",
		};
	}

	const selected = doc.pages.filter((p) => p.page >= startPage && p.page <= clampedEnd);
	const chunks: string[] = [];
	let totalLen = 0;
	let includedEndPage = startPage - 1;
	let truncated = false;

	for (const p of selected) {
		const block = `--- Page ${p.page} ---\n${p.content}`;
		const separatorLen = chunks.length > 0 ? 2 : 0;
		if (chunks.length > 0 && totalLen + separatorLen + block.length > maxChars) {
			truncated = true;
			break;
		}
		if (chunks.length === 0 && block.length > maxChars) {
			chunks.push(`${block.slice(0, maxChars)}\n... [truncated at maxChars=${maxChars}]`);
			totalLen = maxChars;
			includedEndPage = p.page;
			truncated = true;
			break;
		}
		chunks.push(block);
		totalLen += separatorLen + block.length;
		includedEndPage = p.page;
	}

	const hasMoreRequested = includedEndPage < clampedEnd;
	const hasMoreDoc = includedEndPage < totalPages;
	const finalTruncated = truncated || hasMoreRequested;
	const nextPage = hasMoreDoc ? includedEndPage + 1 : null;

	return {
		totalPages,
		startPage,
		endPage: clampedEnd,
		includedEndPage,
		truncated: finalTruncated,
		nextPage,
		metadata: startPage === 1 ? doc.metadata : "",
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
		const rawSnippet = text.slice(start, end).replace(/\s+/g, " ").trim();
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
