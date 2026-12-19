import { getDocument, PDFDataRangeTransport, VerbosityLevel } from "unpdf/pdfjs";

export interface ParsedPdfPage {
	page: number;
	content: string;
}

export interface ParsedPdfDocument {
	metadata: string;
	pages: ParsedPdfPage[];
}

export interface PdfRangeReader {
	size: number;
	readRange(offset: number, length: number): Promise<ArrayBuffer>;
}

export type RangeBudgetReason = "chunks" | "bytes";

export interface ExtractedPdfRangeResult {
	totalPages: number;
	metadata: string;
	pages: ParsedPdfPage[];
	fullDocumentExtracted: boolean;
	rangeRequests: number;
	rangeBytes: number;
	rangeBudgetReached: boolean;
	rangeBudgetReason?: RangeBudgetReason;
}

export interface ExtractedPdfSearchResult {
	totalPages: number;
	searchedStartPage: number;
	searchedEndPage: number;
	nextSearchPage: number | null;
	extractedCharsInWindow: number;
	matches: Array<{ page: number; matches: number; snippet: string }>;
	rangeRequests: number;
	rangeBytes: number;
	rangeBudgetReached: boolean;
	rangeBudgetReason?: RangeBudgetReason;
}

const VIRTUAL_PAGE_CHARS = 12_000;
const MAX_METADATA_CHARS = 1500;
const DEFAULT_RANGE_CHUNK_BYTES = 256 * 1024;
const MAX_RANGE_REQUESTS_PER_CALL = 32;
const MAX_RANGE_BYTES_PER_CALL = 8 * 1024 * 1024;
const MAX_STREAMED_PAGES_PER_CALL = 40;
const MAX_STREAMED_SEARCH_PAGES = 40;
const MAX_PDFJS_IMAGE_PIXELS = 16 * 1024 * 1024;

function isCjkCodePoint(code: number): boolean {
	return (
		(code >= 0x4e00 && code <= 0x9fff) ||
		(code >= 0x3400 && code <= 0x4dbf) ||
		(code >= 0x3000 && code <= 0x303f) ||
		(code >= 0xf900 && code <= 0xfaff) ||
		(code >= 0xff00 && code <= 0xffef) ||
		(code >= 0x20000 && code <= 0x323af)
	);
}

function firstCodePoint(str: string): number {
	return str.codePointAt(0) ?? 0;
}

function lastCodePoint(str: string): number {
	if (!str) return 0;
	const lastIdx = str.length - 1;
	const lastUnit = str.charCodeAt(lastIdx);
	if (lastIdx > 0 && lastUnit >= 0xdc00 && lastUnit <= 0xdfff) {
		const prevUnit = str.charCodeAt(lastIdx - 1);
		if (prevUnit >= 0xd800 && prevUnit <= 0xdbff) {
			return ((prevUnit - 0xd800) << 10) + (lastUnit - 0xdc00) + 0x10000;
		}
	}
	return lastUnit;
}

function isCjkChar(ch: string): boolean {
	if (!ch) return false;
	return isCjkCodePoint(firstCodePoint(ch));
}

function estimateTextWidth(str: string, h: number): number {
	let width = 0;
	for (const ch of str) {
		width += isCjkChar(ch) ? h : h * 0.5;
	}
	return width;
}

function isFullWidthClosingPunct(ch: string): boolean {
	return ch === "）" || ch === "】" || ch === "》" || ch === "」" || ch === "』" || ch === "〕";
}

function isNoSpaceBeforePunct(ch: string): boolean {
	return (
		ch === "）" ||
		ch === "】" ||
		ch === "》" ||
		ch === "」" ||
		ch === "』" ||
		ch === "〕" ||
		ch === "，" ||
		ch === "。" ||
		ch === "；" ||
		ch === "：" ||
		ch === "、" ||
		ch === "！" ||
		ch === "？"
	);
}

function isNoSpaceAfterPunct(ch: string): boolean {
	return ch === "（" || ch === "【" || ch === "《" || ch === "「" || ch === "『" || ch === "〔";
}

function joinWrappedCellText(prev: string, next: string): string {
	const a = prev.trimEnd();
	const b = next.trimStart();
	if (!a) return b;
	if (!b) return a;
	if (a.endsWith("-") && /^[a-z]/.test(b)) {
		return a.slice(0, -1) + b;
	}
	const lastChar = a.slice(-1);
	const firstChar = b.slice(0, 1);
	if (
		(isCjkCodePoint(lastCodePoint(a)) && isCjkCodePoint(firstCodePoint(b))) ||
		isNoSpaceAfterPunct(lastChar) ||
		isNoSpaceBeforePunct(firstChar)
	) {
		return a + b;
	}
	return `${a} ${b}`;
}

function horizontalRangesOverlap(
	aMin: number,
	aMax: number,
	bMin: number,
	bMax: number,
	margin = 2,
): boolean {
	return aMin < bMax - margin && bMin < aMax - margin;
}

interface PositionedTextItem {
	str: string;
	x: number;
	endX: number;
	y: number;
	w: number;
	h: number;
}

interface SpaceSpan {
	x: number;
	endX: number;
	y: number;
}

interface LayoutCell {
	minX: number;
	maxX: number;
	text: string;
	prevH: number;
	origLine: number;
	lastY: number;
	explicitColBreak: boolean;
}

/**
 * Reconstructs readable lines and PPT/PDF tables from PDF.js text items using 2D coordinates.
 * Works cleanly even when cells are wrapped in per-cell clipping paths (`re W* n`) and `/Span MCID`,
 * preserves explicit PDF.js space runs, detects page-level column anchors, and merges vertically
 * centered multi-line table cells back into single logical rows.
 */
export function layoutPdfTextItems(items: ReadonlyArray<unknown>): string {
	const positioned: PositionedTextItem[] = [];
	const spaceSpans: SpaceSpan[] = [];

	for (const raw of items) {
		if (!raw || typeof raw !== "object" || !("str" in raw)) continue;
		const item = raw as {
			str?: unknown;
			transform?: unknown;
			width?: unknown;
			height?: unknown;
		};
		if (typeof item.str !== "string" || item.str.length === 0) continue;
		const tx = Array.isArray(item.transform) ? item.transform : [1, 0, 0, 1, 0, 0];
		const x = typeof tx[4] === "number" && Number.isFinite(tx[4]) ? tx[4] : 0;
		const y = typeof tx[5] === "number" && Number.isFinite(tx[5]) ? tx[5] : 0;
		const w = typeof item.width === "number" && Number.isFinite(item.width) ? item.width : 0;
		if (!item.str.trim()) {
			if (w > 0) {
				spaceSpans.push({ x, endX: x + w, y });
			}
			continue;
		}
		const hCandidate = Math.max(
			typeof item.height === "number" ? Math.abs(item.height) : 0,
			typeof tx[3] === "number" ? Math.abs(tx[3]) : 0,
			typeof tx[0] === "number" ? Math.abs(tx[0]) : 0,
		);
		const h = hCandidate > 0 ? hCandidate : 10;
		const effectiveW = w > 0 ? w : estimateTextWidth(item.str, h);
		positioned.push({ str: item.str, x, endX: x + effectiveW, y, w: effectiveW, h });
	}
	if (positioned.length === 0) return "";

	// Step 1: Group non-whitespace items into visual lines by Y baseline
	positioned.sort((a, b) => b.y - a.y || a.x - b.x);
	const lines: Array<{
		y: number;
		avgH: number;
		items: PositionedTextItem[];
		spaces: SpaceSpan[];
	}> = [];
	for (const item of positioned) {
		let placed = false;
		for (let i = lines.length - 1; i >= Math.max(0, lines.length - 4); i--) {
			const line = lines[i];
			const tol = Math.max(3, Math.min(line.avgH, item.h) * 0.45);
			if (Math.abs(line.y - item.y) <= tol) {
				line.items.push(item);
				line.avgH = (line.avgH * (line.items.length - 1) + item.h) / line.items.length;
				placed = true;
				break;
			}
		}
		if (!placed) {
			lines.push({ y: item.y, avgH: item.h, items: [item], spaces: [] });
		}
	}

	// Attach explicit space spans to the closest visual line within Y tolerance
	for (const sp of spaceSpans) {
		let bestLine: (typeof lines)[number] | null = null;
		let bestDist = Number.POSITIVE_INFINITY;
		for (const line of lines) {
			const tol = Math.max(3, line.avgH * 0.45);
			const dist = Math.abs(line.y - sp.y);
			if (dist <= tol && dist < bestDist) {
				bestDist = dist;
				bestLine = line;
			}
		}
		if (bestLine) {
			bestLine.spaces.push(sp);
		}
	}

	lines.sort((a, b) => b.y - a.y);
	for (const line of lines) {
		line.items.sort((a, b) => a.x - b.x);
	}

	// Step 2: Detect page-level tabular column anchors from repeated non-first item X starts.
	const anchorTolerance = (h: number): number => Math.max(4, Math.min(8, h * 0.35));
	const hasClearColumnBoundary = (prev: PositionedTextItem, cur: PositionedTextItem): boolean => {
		const gap = cur.x - prev.endX;
		const minH = Math.min(prev.h, cur.h);
		const prevLast = prev.str.trimEnd().slice(-1);
		return (
			gap >= Math.max(6, minH * 0.45) || (isFullWidthClosingPunct(prevLast) && gap >= -minH * 0.35)
		);
	};

	const candidateStarts: Array<{ x: number; li: number; gap: number; minH: number }> = [];
	for (let li = 0; li < lines.length; li++) {
		const line = lines[li];
		for (let ii = 1; ii < line.items.length; ii++) {
			const prev = line.items[ii - 1];
			const cur = line.items[ii];
			if (hasClearColumnBoundary(prev, cur)) {
				candidateStarts.push({
					x: cur.x,
					li,
					gap: cur.x - prev.endX,
					minH: Math.min(prev.h, cur.h),
				});
			}
		}
	}
	candidateStarts.sort((a, b) => a.x - b.x);
	const colAnchorClusters: Array<{
		avgX: number;
		avgH: number;
		items: typeof candidateStarts;
		lines: Set<number>;
		hasWideGap: boolean;
	}> = [];
	for (const c of candidateStarts) {
		const last = colAnchorClusters[colAnchorClusters.length - 1];
		const clusterTol = last ? anchorTolerance(Math.min(last.avgH, c.minH)) : 0;
		if (last && Math.abs(last.avgX - c.x) <= clusterTol) {
			last.items.push(c);
			last.lines.add(c.li);
			last.avgX = last.items.reduce((s, v) => s + v.x, 0) / last.items.length;
			last.avgH = last.items.reduce((s, v) => s + v.minH, 0) / last.items.length;
			if (c.gap >= Math.max(12, c.minH * 0.9)) last.hasWideGap = true;
		} else {
			colAnchorClusters.push({
				avgX: c.x,
				avgH: c.minH,
				items: [c],
				lines: new Set([c.li]),
				hasWideGap: c.gap >= Math.max(12, c.minH * 0.9),
			});
		}
	}
	const colAnchors: Array<{ x: number; tol: number }> = [];
	for (const cl of colAnchorClusters) {
		const tol = anchorTolerance(cl.avgH);
		if (cl.lines.size >= 3) {
			colAnchors.push({ x: cl.avgX, tol });
		} else if (cl.lines.size === 2 && cl.hasWideGap) {
			let extraLines = 0;
			for (let li = 0; li < lines.length; li++) {
				if (cl.lines.has(li)) continue;
				const line = lines[li];
				for (let ii = 1; ii < line.items.length; ii++) {
					const prev = line.items[ii - 1];
					const cur = line.items[ii];
					if (Math.abs(cur.x - cl.avgX) > tol) continue;
					const gap = cur.x - prev.endX;
					const minH = Math.min(prev.h, cur.h);
					// Require either a clear boundary or true wide-cell overflow from far left
					const isOverflowFromLeft =
						gap < 0 && prev.x < cur.x - minH * 2 && cur.x - prev.x > minH * 4;
					if (hasClearColumnBoundary(prev, cur) || isOverflowFromLeft) {
						extraLines++;
						break;
					}
				}
			}
			if (extraLines >= 1) {
				colAnchors.push({ x: cl.avgX, tol });
			}
		}
	}

	const isNearColumnAnchor = (x: number): boolean => {
		for (const anchor of colAnchors) {
			if (Math.abs(x - anchor.x) <= anchor.tol) return true;
		}
		return false;
	};

	const hasExplicitSpaceBetween = (
		spaces: ReadonlyArray<SpaceSpan>,
		prevEnd: number,
		curX: number,
	): boolean => {
		for (const sp of spaces) {
			if (sp.x >= prevEnd - 2.5 && sp.endX <= curX + 2.5) {
				return true;
			}
		}
		return false;
	};

	// Step 3: Split each visual line into cells using column anchors + explicit space preservation
	const structuredLines = lines.map((line, lineIdx) => {
		const cells: LayoutCell[] = [];
		let curCell: LayoutCell | null = null;
		for (const it of line.items) {
			const part = it.str;
			if (!curCell) {
				curCell = {
					minX: it.x,
					maxX: it.endX,
					text: part,
					prevH: it.h,
					origLine: lineIdx,
					lastY: line.y,
					explicitColBreak: false,
				};
				continue;
			}
			const gap = it.x - curCell.maxX;
			const minH = Math.min(curCell.prevH, it.h);
			const trimmedPrevText = curCell.text.trimEnd();
			const lastChar = trimmedPrevText.slice(-1);
			const firstChar = part.trimStart().slice(0, 1);
			const bothCjk =
				isCjkCodePoint(lastCodePoint(trimmedPrevText)) &&
				isCjkCodePoint(firstCodePoint(part.trimStart()));
			const colThreshold = Math.max(14, line.avgH * 1.15);
			const anchorHit = isNearColumnAnchor(it.x);
			const isColumnBreak =
				gap > colThreshold ||
				(anchorHit &&
					(gap >= Math.max(3, minH * 0.25) ||
						(isFullWidthClosingPunct(lastChar) && gap >= -minH * 0.4) ||
						(gap < 0 && curCell.minX < it.x - minH * 2 && it.x - curCell.minX > minH * 4)));

			if (isColumnBreak) {
				cells.push(curCell);
				curCell = {
					minX: it.x,
					maxX: it.endX,
					text: part,
					prevH: it.h,
					origLine: lineIdx,
					lastY: line.y,
					explicitColBreak: true,
				};
			} else {
				const explicitSpace = hasExplicitSpaceBetween(line.spaces, curCell.maxX, it.x);
				const spaceThreshold = bothCjk ? Math.max(4, minH * 0.42) : Math.max(1.5, minH * 0.14);
				const suppressForPunct = isNoSpaceBeforePunct(firstChar) || isNoSpaceAfterPunct(lastChar);
				const needsSpace =
					!suppressForPunct &&
					!curCell.text.endsWith(" ") &&
					!part.startsWith(" ") &&
					(gap > spaceThreshold || (explicitSpace && (!bothCjk || gap >= minH * 0.28)));
				if (needsSpace) {
					curCell.text += " ";
				}
				curCell.text += part;
				curCell.maxX = Math.max(curCell.maxX, it.endX);
				curCell.prevH = it.h;
			}
		}
		if (curCell) cells.push(curCell);
		return { y: line.y, avgH: line.avgH, cells };
	});

	// Step 4: Merge vertically-centered multi-line table rows (e.g. PPT cells wrapping across 2-3 lines
	// while adjacent cells in the same row sit vertically middle-aligned between those lines).
	const rows: Array<{
		y: number;
		lastY: number;
		avgH: number;
		mergedSubline: boolean;
		cells: LayoutCell[];
	}> = [];
	for (const sl of structuredLines) {
		const prevRow = rows[rows.length - 1];
		if (prevRow) {
			const dyFromLast = prevRow.lastY - sl.y;
			const maxRowH = Math.max(prevRow.avgH, sl.avgH);
			// Only merge lines separated by strictly less than a single line height (staggered centered cells,
			// supporting up to ~1.8x PPT line spacing while avoiding false merges on tight 1.0-1.2x tables).
			if (dyFromLast >= 0 && dyFromLast <= Math.max(4, maxRowH * 0.9)) {
				const newCells: LayoutCell[] = [];
				const continuations: Array<{ target: LayoutCell; cell: LayoutCell }> = [];
				let validMerge = true;

				for (const c of sl.cells) {
					const overlapping = prevRow.cells.filter((pc) =>
						horizontalRangesOverlap(c.minX, c.maxX, pc.minX, pc.maxX),
					);
					if (overlapping.length === 0) {
						newCells.push(c);
					} else if (overlapping.length === 1) {
						const target = overlapping[0];
						const cellDy = target.lastY - sl.y;
						if (cellDy < maxRowH * 0.8 || cellDy > maxRowH * 1.65) {
							validMerge = false;
							break;
						}
						continuations.push({ target, cell: c });
					} else {
						validMerge = false;
						break;
					}
				}

				const hasUntouchedColumn = continuations.length < prevRow.cells.length;
				const canMerge =
					validMerge &&
					(newCells.length > 0 ||
						(prevRow.mergedSubline && continuations.length > 0 && hasUntouchedColumn));

				if (canMerge) {
					for (const { target, cell } of continuations) {
						target.text = joinWrappedCellText(target.text, cell.text);
						target.minX = Math.min(target.minX, cell.minX);
						target.maxX = Math.max(target.maxX, cell.maxX);
						target.lastY = sl.y;
					}
					for (const nc of newCells) {
						prevRow.cells.push({ ...nc, lastY: sl.y });
					}
					prevRow.cells.sort((a, b) => a.minX - b.minX);
					prevRow.lastY = sl.y;
					prevRow.mergedSubline = true;
					continue;
				}
			}
		}
		rows.push({
			y: sl.y,
			lastY: sl.y,
			avgH: sl.avgH,
			mergedSubline: false,
			cells: sl.cells.map((c) => ({ ...c, lastY: sl.y })),
		});
	}

	const outLines: string[] = [];
	for (const row of rows) {
		let lineText = "";
		let prevCell: LayoutCell | null = null;
		let pendingPipe = false;
		for (const c of row.cells) {
			const clean = sanitizeExtractedText(c.text)
				.replace(/[ \t]+/g, " ")
				.trim();
			if (!clean) continue;
			if (!prevCell) {
				lineText = clean;
				prevCell = c;
				continue;
			}
			const gap = c.minX - prevCell.maxX;
			const isSeparatorPipe =
				clean === "|" &&
				((c.explicitColBreak && prevCell.origLine === c.origLine) ||
					gap > Math.max(3, row.avgH * 0.25) ||
					isNearColumnAnchor(c.minX));
			if (isSeparatorPipe) {
				pendingPipe = true;
				prevCell = c;
				continue;
			}
			const lastChar = lineText.slice(-1);
			const firstChar = clean.slice(0, 1);
			const colBreak =
				pendingPipe ||
				(c.explicitColBreak && prevCell.origLine === c.origLine) ||
				gap > Math.max(12, row.avgH * 0.9) ||
				(isNearColumnAnchor(c.minX) &&
					(gap >= Math.max(3, row.avgH * 0.2) ||
						(isFullWidthClosingPunct(lastChar) && gap >= -row.avgH * 0.4)));
			pendingPipe = false;
			if (colBreak) {
				lineText = lineText ? `${lineText} | ${clean}` : clean;
			} else {
				const suppress = isNoSpaceBeforePunct(firstChar) || isNoSpaceAfterPunct(lastChar);
				if (!suppress && gap > Math.max(1.5, row.avgH * 0.14)) {
					lineText += ` ${clean}`;
				} else {
					lineText += clean;
				}
			}
			prevCell = c;
		}
		if (pendingPipe) {
			lineText = lineText ? `${lineText} |` : "|";
		}
		if (lineText) {
			outLines.push(lineText);
		}
	}
	return outLines.join("\n");
}

class RangeBudgetExceededError extends Error {
	readonly reason: RangeBudgetReason;

	constructor(reason: RangeBudgetReason, limit: number) {
		super(
			reason === "bytes"
				? `PDF range byte budget exceeded (${(limit / (1024 * 1024)).toFixed(1)} MB)`
				: `PDF range request budget exceeded (${limit} chunks)`,
		);
		this.name = "RangeBudgetExceededError";
		this.reason = reason;
	}
}

class R2PdfRangeTransport extends PDFDataRangeTransport {
	rangeRequests = 0;
	rangeBytes = 0;
	budgetExceeded = false;
	budgetReason: RangeBudgetReason | null = null;
	fatalError: unknown = null;
	private abortedFlag = false;
	private onStopCallback: (() => void) | null = null;
	private readonly reader: PdfRangeReader;
	private readonly maxRangeRequests: number;
	private readonly maxRangeBytes: number;

	constructor(
		reader: PdfRangeReader,
		maxRangeRequests = MAX_RANGE_REQUESTS_PER_CALL,
		maxRangeBytes = MAX_RANGE_BYTES_PER_CALL,
	) {
		super(reader.size, null);
		this.reader = reader;
		this.maxRangeRequests = maxRangeRequests;
		this.maxRangeBytes = maxRangeBytes;
	}

	setOnStop(callback: () => void): void {
		this.onStopCallback = callback;
		if (this.abortedFlag) {
			callback();
		}
	}

	private stopWithError(err: unknown, budgetReason: RangeBudgetReason | null = null): void {
		if (this.abortedFlag) return;
		if (budgetReason) {
			this.budgetExceeded = true;
			this.budgetReason = budgetReason;
		}
		this.fatalError = err;
		this.abortedFlag = true;
		super.abort();
		this.onStopCallback?.();
	}

	override requestDataRange(begin: number, end: number): void {
		if (this.abortedFlag) return;
		const length = Math.max(0, Math.min(end, this.reader.size) - begin);
		if (length <= 0) {
			this.onDataRange(begin, new Uint8Array(0));
			return;
		}
		if (this.rangeRequests >= this.maxRangeRequests) {
			this.stopWithError(new RangeBudgetExceededError("chunks", this.maxRangeRequests), "chunks");
			return;
		}
		if (this.rangeBytes + length > this.maxRangeBytes) {
			this.stopWithError(new RangeBudgetExceededError("bytes", this.maxRangeBytes), "bytes");
			return;
		}
		this.rangeRequests++;
		this.rangeBytes += length;
		void this.reader
			.readRange(begin, length)
			.then((buf) => {
				if (this.abortedFlag) return;
				this.onDataRange(begin, new Uint8Array(buf));
			})
			.catch((err) => {
				this.stopWithError(err, null);
			});
	}

	override abort(): void {
		this.abortedFlag = true;
		super.abort();
	}
}

async function readPdfDocumentMetadata(doc: {
	getMetadata: () => Promise<{ info?: Record<string, unknown> }>;
}): Promise<string> {
	try {
		const meta = await doc.getMetadata();
		const info = meta?.info;
		if (!info || typeof info !== "object") return "";
		const lines: string[] = [];
		for (const key of ["Title", "Author", "Subject"] as const) {
			const val = info[key];
			if (typeof val === "string") {
				const clean = sanitizeExtractedText(val).trim();
				if (clean) lines.push(`${key}: ${clean}`);
			}
		}
		return lines.join("\n");
	} catch {
		return "";
	}
}

export function formatPdfDocumentMarkdown(doc: ParsedPdfDocument): string {
	const parts: string[] = [];
	if (doc.metadata.trim()) {
		parts.push(doc.metadata.trim());
	}
	for (const p of doc.pages) {
		parts.push(`### Page ${p.page}\n${p.content}`);
	}
	return parts.join("\n\n");
}

function buildPdfDocumentOptions(
	source: { data: Uint8Array } | { range: R2PdfRangeTransport; length: number; chunkSize: number },
) {
	const base = {
		verbosity: VerbosityLevel.ERRORS,
		useSystemFonts: true,
		isEvalSupported: false,
		disableFontFace: true,
		maxImageSize: MAX_PDFJS_IMAGE_PIXELS,
	};
	if ("data" in source) {
		return { ...base, data: source.data };
	}
	return {
		...base,
		range: source.range,
		length: source.length,
		rangeChunkSize: source.chunkSize,
		disableAutoFetch: true,
		disableStream: true,
	};
}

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
	options?: {
		startPage?: number;
		endPage?: number;
		maxChars?: number;
		charOffset?: number;
		totalPagesOverride?: number;
	},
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
	const totalPages = Math.max(maxPageNumber, options?.totalPagesOverride ?? 0);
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
		const nextPresent =
			sortedPages.find((p) => p.page > clampedEnd)?.page ??
			(clampedEnd < totalPages ? clampedEnd + 1 : null);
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
			: (sortedPages.find((p) => p.page > includedEndPage)?.page ??
				(includedEndPage < totalPages ? includedEndPage + 1 : null));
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

export async function inspectAndExtractOrSearchPdf(
	source: { data: Uint8Array } | { rangeReader: PdfRangeReader; rangeChunkSize?: number },
	options: {
		query?: string;
		startPage?: number;
		endPage?: number;
		maxChars?: number;
		charOffset?: number;
		extractAllIfPagesAtMost?: number;
		maxPagesPerCall?: number;
		maxSearchPages?: number;
		searchLimit?: number;
		maxRangeRequests?: number;
		maxRangeBytes?: number;
		signal?: AbortSignal;
	},
): Promise<
	| { kind: "extracted"; result: ExtractedPdfRangeResult }
	| { kind: "searched"; result: ExtractedPdfSearchResult }
> {
	const signal = options.signal;
	const throwIfAborted = () => {
		if (signal?.aborted) {
			throw signal.reason instanceof Error ? signal.reason : new Error("PDF parsing aborted");
		}
	};
	throwIfAborted();

	let transport: R2PdfRangeTransport | null = null;
	let docOptions: ReturnType<typeof buildPdfDocumentOptions>;
	if ("rangeReader" in source) {
		transport = new R2PdfRangeTransport(
			source.rangeReader,
			options.maxRangeRequests ?? MAX_RANGE_REQUESTS_PER_CALL,
			options.maxRangeBytes ?? MAX_RANGE_BYTES_PER_CALL,
		);
		docOptions = buildPdfDocumentOptions({
			range: transport,
			length: source.rangeReader.size,
			chunkSize: source.rangeChunkSize ?? DEFAULT_RANGE_CHUNK_BYTES,
		});
	} else {
		docOptions = buildPdfDocumentOptions({ data: source.data });
	}
	const isRange = transport !== null;
	const loadingTask = getDocument(docOptions);
	// Suppress unhandled rejection if loadingTask is destroyed before/after racing
	loadingTask.promise.catch(() => {});

	let destroyPromise: Promise<void> | null = null;
	const destroyOnce = (): Promise<void> => {
		if (!destroyPromise) {
			destroyPromise = loadingTask.destroy().catch(() => {});
		}
		return destroyPromise;
	};

	let triggerStop!: (err: unknown) => void;
	const stopPromise = new Promise<never>((_, reject) => {
		triggerStop = reject;
	});
	// Avoid unhandled rejection if stop fires while not currently racing
	stopPromise.catch(() => {});

	const raceStop = <T>(p: Promise<T>): Promise<T> => {
		p.catch(() => {});
		return Promise.race([p, stopPromise]);
	};

	transport?.setOnStop(() => {
		// Trigger stopPromise immediately; defer loadingTask.destroy() to finally (after
		// PDF.js's synchronous getRangeReader finishes attaching its own rejection handlers).
		triggerStop(transport.fatalError ?? new Error("PDF range transport stopped"));
	});

	const onAbort = () => {
		transport?.abort();
		triggerStop(signal?.reason instanceof Error ? signal.reason : new Error("PDF parsing aborted"));
	};
	signal?.addEventListener("abort", onAbort, { once: true });

	let docLoaded = false;

	try {
		const doc = await raceStop(loadingTask.promise);
		docLoaded = true;
		throwIfAborted();
		const totalPages = doc.numPages;

		const fullDocMode =
			!isRange &&
			options.extractAllIfPagesAtMost !== undefined &&
			totalPages <= options.extractAllIfPagesAtMost;

		// When searching an uncached large/long PDF, search incrementally page-by-page without caching full doc.
		if (options.query && !fullDocMode) {
			const q = options.query.trim();
			const qLower = q.toLowerCase();
			const safeLimit = Math.max(1, Math.min(options.searchLimit ?? 20, 50));
			if (totalPages === 0 || !q) {
				return {
					kind: "searched",
					result: {
						totalPages,
						searchedStartPage: 1,
						searchedEndPage: 0,
						nextSearchPage: null,
						extractedCharsInWindow: 0,
						matches: [],
						rangeRequests: transport?.rangeRequests ?? 0,
						rangeBytes: transport?.rangeBytes ?? 0,
						rangeBudgetReached: false,
					},
				};
			}

			const startPage = Math.max(1, Math.min(options.startPage ?? 1, totalPages));
			const maxPages = options.maxSearchPages ?? MAX_STREAMED_SEARCH_PAGES;
			const requestedEnd = options.endPage ?? totalPages;
			const endPage = Math.min(
				totalPages,
				Math.max(startPage, Math.min(requestedEnd, startPage + maxPages - 1)),
			);

			const matches: Array<{ page: number; matches: number; snippet: string }> = [];
			let searchedEndPage = startPage - 1;
			let extractedCharsInWindow = 0;
			let rangeBudgetReached = false;

			for (let pageNum = startPage; pageNum <= endPage; pageNum++) {
				throwIfAborted();
				try {
					const page = await raceStop(doc.getPage(pageNum));
					try {
						const textContent = await raceStop(page.getTextContent());
						throwIfAborted();
						const text = layoutPdfTextItems(textContent.items);
						searchedEndPage = pageNum;
						extractedCharsInWindow += text.replace(/\s+/g, "").length;

						const lower = text.toLowerCase();
						let idx = lower.indexOf(qLower);
						if (idx !== -1) {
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
							matches.push({ page: pageNum, matches: count, snippet });
							if (matches.length >= safeLimit) {
								break;
							}
						}
					} finally {
						page.cleanup();
					}
				} catch (err) {
					if (signal?.aborted) {
						throwIfAborted();
					}
					if (transport?.budgetExceeded) {
						rangeBudgetReached = true;
						break;
					}
					throw err;
				}
			}

			const nextSearchPage =
				searchedEndPage >= startPage && searchedEndPage < totalPages ? searchedEndPage + 1 : null;
			return {
				kind: "searched",
				result: {
					totalPages,
					searchedStartPage: startPage,
					searchedEndPage: Math.max(startPage - 1, searchedEndPage),
					nextSearchPage,
					extractedCharsInWindow,
					matches,
					rangeRequests: transport?.rangeRequests ?? 0,
					rangeBytes: transport?.rangeBytes ?? 0,
					rangeBudgetReached,
					...(rangeBudgetReached && transport?.budgetReason
						? { rangeBudgetReason: transport.budgetReason }
						: {}),
				},
			};
		}

		const metadata = await raceStop(
			readPdfDocumentMetadata(
				doc as unknown as { getMetadata: () => Promise<{ info?: Record<string, unknown> }> },
			),
		);
		throwIfAborted();
		if (totalPages === 0) {
			return {
				kind: "extracted",
				result: {
					totalPages: 0,
					metadata,
					pages: [],
					fullDocumentExtracted: true,
					rangeRequests: transport?.rangeRequests ?? 0,
					rangeBytes: transport?.rangeBytes ?? 0,
					rangeBudgetReached: false,
				},
			};
		}

		const rawStart = options.startPage ?? 1;
		const startPage = fullDocMode ? 1 : Math.max(1, Math.min(rawStart, totalPages));
		const maxPerCall = options.maxPagesPerCall ?? MAX_STREAMED_PAGES_PER_CALL;
		const requestedEnd = options.endPage ?? totalPages;
		const endPage = fullDocMode
			? totalPages
			: Math.min(
					totalPages,
					Math.max(startPage, Math.min(requestedEnd, startPage + maxPerCall - 1)),
				);
		const maxChars = Math.max(1000, Math.min(options.maxChars ?? 20000, 60000));
		const charOffset =
			options.charOffset && Number.isInteger(options.charOffset) && options.charOffset > 0
				? options.charOffset
				: 0;
		const charBudget = maxChars + charOffset;

		const pages: ParsedPdfPage[] = [];
		let accumulatedChars = 0;
		let rangeBudgetReached = false;

		for (let pageNum = startPage; pageNum <= endPage; pageNum++) {
			throwIfAborted();
			try {
				const page = await raceStop(doc.getPage(pageNum));
				try {
					const textContent = await raceStop(page.getTextContent());
					throwIfAborted();
					const text = layoutPdfTextItems(textContent.items);
					pages.push({ page: pageNum, content: text });
					if (!fullDocMode) {
						accumulatedChars += text.length + 24;
						if (accumulatedChars >= charBudget && pageNum < endPage) {
							break;
						}
					}
				} finally {
					page.cleanup();
				}
			} catch (err) {
				if (signal?.aborted) {
					throwIfAborted();
				}
				if (transport?.budgetExceeded) {
					rangeBudgetReached = true;
					break;
				}
				throw err;
			}
		}

		return {
			kind: "extracted",
			result: {
				totalPages,
				metadata,
				pages,
				fullDocumentExtracted: fullDocMode,
				rangeRequests: transport?.rangeRequests ?? 0,
				rangeBytes: transport?.rangeBytes ?? 0,
				rangeBudgetReached,
				...(rangeBudgetReached && transport?.budgetReason
					? { rangeBudgetReason: transport.budgetReason }
					: {}),
			},
		};
	} catch (err) {
		if (signal?.aborted) {
			throw signal.reason instanceof Error ? signal.reason : err;
		}
		if (transport?.budgetExceeded) {
			const startPage = Math.max(1, options.startPage ?? 1);
			if (options.query) {
				return {
					kind: "searched",
					result: {
						totalPages: 0,
						searchedStartPage: startPage,
						searchedEndPage: startPage - 1,
						nextSearchPage: null,
						extractedCharsInWindow: 0,
						matches: [],
						rangeRequests: transport.rangeRequests,
						rangeBytes: transport.rangeBytes,
						rangeBudgetReached: true,
						...(transport.budgetReason ? { rangeBudgetReason: transport.budgetReason } : {}),
					},
				};
			}
			return {
				kind: "extracted",
				result: {
					totalPages: 0,
					metadata: "",
					pages: [],
					fullDocumentExtracted: false,
					rangeRequests: transport.rangeRequests,
					rangeBytes: transport.rangeBytes,
					rangeBudgetReached: true,
					...(transport.budgetReason ? { rangeBudgetReason: transport.budgetReason } : {}),
				},
			};
		}
		if (transport?.fatalError && !(transport.fatalError instanceof RangeBudgetExceededError)) {
			throw transport.fatalError;
		}
		throw err;
	} finally {
		signal?.removeEventListener("abort", onAbort);
		transport?.abort();
		if (docLoaded || !isRange) {
			await destroyOnce();
		} else {
			// Avoid pdfjs's internal unhandled rejection in pdfManagerReady() while loadDocument() is still
			// awaiting aborted range reads; once loadingTask.promise settles (resolved or rejected), destroy it.
			void loadingTask.promise
				.catch(() => {})
				.finally(() => {
					void destroyOnce();
				});
		}
	}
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
