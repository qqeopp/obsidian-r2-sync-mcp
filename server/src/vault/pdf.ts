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

export interface PdfPageSearchMatch {
	page: number;
	matches: number;
	snippet: string;
}

export interface PdfSearchWindowResult {
	totalPages: number;
	searchedStartPage: number;
	searchedEndPage: number;
	nextSearchPage: number | null;
	truncated: boolean;
	outOfRange: boolean;
	matches: PdfPageSearchMatch[];
}

export interface ExtractedPdfRangeResult {
	totalPages: number;
	metadata: string;
	pages: ParsedPdfPage[];
	fullDocumentExtracted: boolean;
	rangeRequests: number;
	rangeBytes: number;
	rangeBudgetReached: boolean;
	rangeBudgetReason?: RangeBudgetReason;
	outOfRange?: boolean;
}

export interface ExtractedPdfSearchResult {
	totalPages: number;
	searchedStartPage: number;
	searchedEndPage: number;
	nextSearchPage: number | null;
	extractedCharsInWindow: number;
	matches: PdfPageSearchMatch[];
	rangeRequests: number;
	rangeBytes: number;
	rangeBudgetReached: boolean;
	rangeBudgetReason?: RangeBudgetReason;
	truncated?: boolean;
	outOfRange?: boolean;
}

export interface SlicedPdfPagesResult {
	totalPages: number;
	startPage: number;
	endPage: number;
	includedEndPage: number;
	truncated: boolean;
	nextPage: number | null;
	nextCharOffset?: number;
	outOfRange?: boolean;
	metadata: string;
	content: string;
}

const VIRTUAL_PAGE_CHARS = 12_000;
const MAX_METADATA_CHARS = 1500;
const DEFAULT_RANGE_CHUNK_BYTES = 256 * 1024;
const MAX_RANGE_REQUESTS_PER_CALL = 32;
const MAX_RANGE_BYTES_PER_CALL = 8 * 1024 * 1024;
const MAX_STREAMED_PAGES_PER_CALL = 40;
const MAX_STREAMED_SEARCH_PAGES = 40;
const MAX_PDFJS_IMAGE_PIXELS = 4 * 1024 * 1024;
const PDF_CLEANUP_INTERVAL_PAGES = 20;
const MAX_ABORT_UNBLOCK_REQUESTS = 4;
const PRELOAD_SETTLE_WAIT_MS = 250;

const PDF_PAGE_MARKER_LINE_PREFIX = "<!-- obsidian-pdf-page:";
const PDF_PAGE_MARKER_REGEX =
	/^<!-- obsidian-pdf-page:(\d+) -->(?:\n###[ \t]+Page[ \t]+\1)?[ \t]*$/gm;
const LEGACY_PAGE_HEADING_REGEX = /^###\s+Page\s+(\d+)\s*$/gim;

function isDisallowedControlCode(code: number): boolean {
	return (
		code <= 0x08 ||
		code === 0x0b ||
		code === 0x0c ||
		(code >= 0x0e && code <= 0x1f) ||
		code === 0x7f
	);
}

/**
 * Han ideographs + Japanese Kana + CJK punctuation that typically do not require
 * inter-character spaces when adjacent.
 */
function isNoSpaceCjkCodePoint(code: number): boolean {
	return (
		(code >= 0x4e00 && code <= 0x9fff) || // CJK Unified Ideographs
		(code >= 0x3400 && code <= 0x4dbf) || // CJK Extension A
		(code >= 0x2e80 && code <= 0x2fdf) || // CJK Radicals / Kangxi
		(code >= 0x3000 && code <= 0x303f) || // CJK Symbols & Punctuation
		(code >= 0x3040 && code <= 0x309f) || // Japanese Hiragana
		(code >= 0x30a0 && code <= 0x30ff) || // Japanese Katakana
		(code >= 0x31f0 && code <= 0x31ff) || // Katakana Phonetic Extensions
		(code >= 0xf900 && code <= 0xfaff) || // CJK Compatibility Ideographs
		(code >= 0xff00 && code <= 0xffef) || // Halfwidth & Fullwidth Forms
		(code >= 0x20000 && code <= 0x323af) // CJK Extensions B-H
	);
}

/**
 * Full-width scripts whose glyphs occupy ~1em square width (including Korean Hangul,
 * while excluding halfwidth Katakana 0xFF61..0xFF9F).
 */
function isFullWidthCodePoint(code: number): boolean {
	if (code >= 0xff61 && code <= 0xff9f) return false;
	return (
		isNoSpaceCjkCodePoint(code) ||
		(code >= 0xac00 && code <= 0xd7af) || // Korean Hangul Syllables
		(code >= 0x1100 && code <= 0x11ff) || // Hangul Jamo
		(code >= 0x3130 && code <= 0x318f) // Hangul Compatibility Jamo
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

function isLowSurrogate(codeUnit: number): boolean {
	return codeUnit >= 0xdc00 && codeUnit <= 0xdfff;
}

function isHighSurrogate(codeUnit: number): boolean {
	return codeUnit >= 0xd800 && codeUnit <= 0xdbff;
}

function estimateTextWidth(str: string, h: number): number {
	let width = 0;
	for (const ch of str) {
		width += isFullWidthCodePoint(firstCodePoint(ch)) ? h : h * 0.5;
	}
	return width;
}

function isFullWidthClosingPunct(ch: string): boolean {
	return (
		ch === "）" ||
		ch === "】" ||
		ch === "》" ||
		ch === "」" ||
		ch === "』" ||
		ch === "〕" ||
		ch === "〉" ||
		ch === "｝" ||
		ch === "］" ||
		ch === "”" ||
		ch === "’"
	);
}

function isNoSpaceBeforePunct(ch: string): boolean {
	return (
		isFullWidthClosingPunct(ch) ||
		ch === "，" ||
		ch === "。" ||
		ch === "；" ||
		ch === "：" ||
		ch === "、" ||
		ch === "！" ||
		ch === "？" ||
		ch === "…" ||
		ch === "—" ||
		ch === "·"
	);
}

function isNoSpaceAfterPunct(ch: string): boolean {
	return (
		ch === "（" ||
		ch === "【" ||
		ch === "《" ||
		ch === "「" ||
		ch === "『" ||
		ch === "〔" ||
		ch === "〈" ||
		ch === "｛" ||
		ch === "［" ||
		ch === "“" ||
		ch === "‘" ||
		ch === "—" ||
		ch === "·"
	);
}

function joinWrappedCellText(prev: string, next: string): string {
	const a = prev.trimEnd();
	const b = next.trimStart();
	if (!a) return b;
	if (!b) return a;
	if ((a.endsWith("-") || a.endsWith("\u00ad")) && /^[a-z]/.test(b)) {
		return a.slice(0, -1) + b;
	}
	const lastChar = a.slice(-1);
	const firstChar = b.slice(0, 1);
	if (
		(isNoSpaceCjkCodePoint(lastCodePoint(a)) && isNoSpaceCjkCodePoint(firstCodePoint(b))) ||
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

function normalizeRotationAngle(rotate?: number): 0 | 90 | 180 | 270 {
	if (typeof rotate !== "number" || !Number.isFinite(rotate)) return 0;
	const mod = (((Math.round(rotate / 90) * 90) % 360) + 360) % 360;
	if (mod === 90 || mod === 180 || mod === 270) return mod;
	return 0;
}

function rotatePoint(x: number, y: number, angle: 0 | 90 | 180 | 270): { x: number; y: number } {
	switch (angle) {
		case 90:
			// Clockwise 90° page: original left (+x) becomes top-to-bottom (-visY), bottom-to-top (+y) becomes left-to-right (+visX)
			return { x: y, y: -x };
		case 180:
			return { x: -x, y: -y };
		case 270:
			// Counter-clockwise 90° page: original right (-x) becomes top-to-bottom (+visY), top-to-bottom (-y) becomes left-to-right (-visX)
			return { x: -y, y: x };
		default:
			return { x, y };
	}
}

/**
 * Reconstructs readable lines and PPT/PDF tables from PDF.js text items using 2D coordinates.
 * Works cleanly even when cells are wrapped in per-cell clipping paths (`re W* n`) and `/Span MCID`,
 * preserves explicit PDF.js space runs, detects page-level column anchors, handles rotated pages/text,
 * and merges vertically centered multi-line table cells back into single logical rows.
 */
export function layoutPdfTextItems(
	items: ReadonlyArray<unknown>,
	options?: { pageRotate?: number },
): string {
	interface RawPositioned {
		str: string;
		rawX: number;
		rawY: number;
		w: number;
		h: number;
		tx0: number;
		tx1: number;
		isSpace: boolean;
	}

	const rawItems: RawPositioned[] = [];
	let verticalPosCount = 0;
	let verticalNegCount = 0;
	let horizontalCount = 0;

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
		const tx0 = typeof tx[0] === "number" && Number.isFinite(tx[0]) ? tx[0] : 0;
		const tx1 = typeof tx[1] === "number" && Number.isFinite(tx[1]) ? tx[1] : 0;
		const tx2 = typeof tx[2] === "number" && Number.isFinite(tx[2]) ? tx[2] : 0;
		const tx3 = typeof tx[3] === "number" && Number.isFinite(tx[3]) ? tx[3] : 0;
		const rawX = typeof tx[4] === "number" && Number.isFinite(tx[4]) ? tx[4] : 0;
		const rawY = typeof tx[5] === "number" && Number.isFinite(tx[5]) ? tx[5] : 0;
		const w = typeof item.width === "number" && Number.isFinite(item.width) ? item.width : 0;

		if (!item.str.trim()) {
			if (w > 0) {
				rawItems.push({ str: item.str, rawX, rawY, w, h: 0, tx0, tx1, isSpace: true });
			}
			continue;
		}

		const hCandidate = Math.max(
			typeof item.height === "number" && Number.isFinite(item.height) ? Math.abs(item.height) : 0,
			Math.hypot(tx0, tx1),
			Math.hypot(tx2, tx3),
		);
		const h = hCandidate > 0 ? hCandidate : 10;
		const effectiveW = w > 0 ? w : estimateTextWidth(item.str, h);
		if (Math.abs(tx1) > Math.abs(tx0) * 2) {
			if (tx1 > 0) verticalPosCount++;
			else verticalNegCount++;
		} else {
			horizontalCount++;
		}
		rawItems.push({ str: item.str, rawX, rawY, w: effectiveW, h, tx0, tx1, isSpace: false });
	}

	let effectiveRotation = normalizeRotationAngle(options?.pageRotate);
	const totalNonSpace = horizontalCount + verticalPosCount + verticalNegCount;
	if (effectiveRotation === 0 && totalNonSpace > 0) {
		if (verticalPosCount / totalNonSpace >= 0.8) {
			effectiveRotation = 90;
		} else if (verticalNegCount / totalNonSpace >= 0.8) {
			effectiveRotation = 270;
		}
	}

	const positioned: PositionedTextItem[] = [];
	const spaceSpans: SpaceSpan[] = [];
	for (const r of rawItems) {
		const pt = rotatePoint(r.rawX, r.rawY, effectiveRotation);
		if (r.isSpace) {
			spaceSpans.push({ x: pt.x, endX: pt.x + r.w, y: pt.y });
		} else {
			positioned.push({
				str: r.str,
				x: pt.x,
				endX: pt.x + r.w,
				y: pt.y,
				w: r.w,
				h: r.h,
			});
		}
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

	lines.sort((a, b) => b.y - a.y);

	// Attach explicit space spans to the closest visual line via binary search on descending line.y
	if (spaceSpans.length > 0 && lines.length > 0) {
		for (const sp of spaceSpans) {
			let lo = 0;
			let hi = lines.length - 1;
			while (lo < hi) {
				const mid = (lo + hi) >>> 1;
				if (lines[mid].y > sp.y) {
					lo = mid + 1;
				} else {
					hi = mid;
				}
			}
			let bestLine: (typeof lines)[number] | null = null;
			let bestDist = Number.POSITIVE_INFINITY;
			// Inspect a small window around the insertion index (covering varying line heights)
			const scanStart = Math.max(0, lo - 3);
			const scanEnd = Math.min(lines.length - 1, lo + 3);
			for (let idx = scanStart; idx <= scanEnd; idx++) {
				const line = lines[idx];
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
	}

	for (const line of lines) {
		line.items.sort((a, b) => a.x - b.x);
		if (line.spaces.length > 1) {
			line.spaces.sort((a, b) => a.x - b.x);
		}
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
					const isOverflowFromLeft = gap < 0 && cur.x - prev.x > minH * 4;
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
		if (spaces.length === 0) return false;
		const minX = prevEnd - 2.5;
		const maxEndX = curX + 2.5;
		let lo = 0;
		let hi = spaces.length;
		while (lo < hi) {
			const mid = (lo + hi) >>> 1;
			if (spaces[mid].x < minX) {
				lo = mid + 1;
			} else {
				hi = mid;
			}
		}
		for (let i = lo; i < spaces.length; i++) {
			const sp = spaces[i];
			if (sp.x > maxEndX) break;
			if (sp.endX <= maxEndX) return true;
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
			const prevIsCjk = isNoSpaceCjkCodePoint(lastCodePoint(trimmedPrevText));
			const nextIsCjk = isNoSpaceCjkCodePoint(firstCodePoint(part.trimStart()));
			const bothCjk = prevIsCjk && nextIsCjk;
			const colThreshold = Math.max(14, line.avgH * 1.15);
			const anchorHit = isNearColumnAnchor(it.x);
			const isColumnBreak =
				gap > colThreshold ||
				(anchorHit &&
					(gap >= Math.max(3, minH * 0.25) ||
						(isFullWidthClosingPunct(lastChar) && gap >= -minH * 0.4) ||
						(gap < 0 && it.x - curCell.minX > minH * 4)));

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
				const suppressForPunct =
					isNoSpaceBeforePunct(firstChar) ||
					isNoSpaceAfterPunct(lastChar) ||
					(prevIsCjk && isNoSpaceAfterPunct(firstChar)) ||
					(nextIsCjk && isNoSpaceBeforePunct(lastChar));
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
			const comparableFontSize =
				Math.min(prevCell.prevH, c.prevH) >= Math.max(prevCell.prevH, c.prevH) * 0.75;
			const staggeredColBreak =
				row.mergedSubline &&
				prevCell.origLine !== c.origLine &&
				comparableFontSize &&
				gap >= Math.max(6, row.avgH * 0.45);
			const colBreak =
				pendingPipe ||
				(c.explicitColBreak && prevCell.origLine === c.origLine) ||
				staggeredColBreak ||
				gap > Math.max(12, row.avgH * 0.9) ||
				(isNearColumnAnchor(c.minX) &&
					(gap >= Math.max(3, row.avgH * 0.2) ||
						(isFullWidthClosingPunct(lastChar) && gap >= -row.avgH * 0.4)));
			pendingPipe = false;
			if (colBreak) {
				lineText = lineText ? `${lineText} | ${clean}` : clean;
			} else {
				const suppress =
					isNoSpaceBeforePunct(firstChar) ||
					isNoSpaceAfterPunct(lastChar) ||
					(isNoSpaceCjkCodePoint(lastCodePoint(lineText)) && isNoSpaceAfterPunct(firstChar)) ||
					(isNoSpaceCjkCodePoint(firstCodePoint(clean)) && isNoSpaceBeforePunct(lastChar));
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
	private docLoadedFlag = false;
	private unblockCount = 0;
	private pendingRanges = new Map<number, number>();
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

	markDocLoaded(): void {
		this.docLoadedFlag = true;
		this.pendingRanges.clear();
	}

	setOnStop(callback: () => void): void {
		this.onStopCallback = callback;
		if (this.abortedFlag) {
			callback();
		}
	}

	private unblockPendingRanges(): void {
		if (this.docLoadedFlag || this.pendingRanges.size === 0) {
			this.pendingRanges.clear();
			return;
		}
		const entries = [...this.pendingRanges.entries()];
		this.pendingRanges.clear();
		for (const [begin, length] of entries) {
			if (this.unblockCount >= MAX_ABORT_UNBLOCK_REQUESTS) break;
			this.unblockCount++;
			try {
				this.onDataRange(begin, new Uint8Array(length));
			} catch {
				// Ignore if transport listener is not attached yet or already torn down
			}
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
		this.unblockPendingRanges();
		super.abort();
		this.onStopCallback?.();
	}

	override requestDataRange(begin: number, end: number): void {
		const length = Math.max(0, Math.min(end, this.reader.size) - begin);
		if (this.abortedFlag) {
			if (!this.docLoadedFlag && this.unblockCount < MAX_ABORT_UNBLOCK_REQUESTS) {
				this.unblockCount++;
				try {
					this.onDataRange(begin, new Uint8Array(length));
				} catch {
					// Ignore if transport is already torn down
				}
			}
			return;
		}
		if (length <= 0) {
			this.onDataRange(begin, new Uint8Array(0));
			return;
		}
		if (this.rangeRequests >= this.maxRangeRequests) {
			this.pendingRanges.set(begin, length);
			this.stopWithError(new RangeBudgetExceededError("chunks", this.maxRangeRequests), "chunks");
			return;
		}
		if (this.rangeBytes + length > this.maxRangeBytes) {
			this.pendingRanges.set(begin, length);
			this.stopWithError(new RangeBudgetExceededError("bytes", this.maxRangeBytes), "bytes");
			return;
		}
		this.rangeRequests++;
		this.rangeBytes += length;
		this.pendingRanges.set(begin, length);
		void this.reader
			.readRange(begin, length)
			.then((buf) => {
				if (this.abortedFlag) {
					this.pendingRanges.delete(begin);
					return;
				}
				if (buf.byteLength !== length) {
					this.stopWithError(
						new Error(
							`PDF range read size mismatch at offset ${begin}: expected ${length} bytes, got ${buf.byteLength}`,
						),
						null,
					);
					return;
				}
				this.pendingRanges.delete(begin);
				this.onDataRange(begin, new Uint8Array(buf));
			})
			.catch((err) => {
				this.stopWithError(err, null);
			});
	}

	override abort(): void {
		this.abortedFlag = true;
		this.unblockPendingRanges();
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

function escapeInternalPageMarkers(text: string): string {
	if (!text.includes(PDF_PAGE_MARKER_LINE_PREFIX)) return text;
	return text.replace(/^<!-- obsidian-pdf-page:/gm, "<!-- obsidian-pdf-page-text:");
}

export function formatPdfDocumentMarkdown(doc: ParsedPdfDocument): string {
	const parts: string[] = [];
	if (doc.metadata.trim()) {
		parts.push(escapeInternalPageMarkers(doc.metadata.trim()));
	}
	for (const p of doc.pages) {
		const safeContent = escapeInternalPageMarkers(p.content);
		parts.push(`<!-- obsidian-pdf-page:${p.page} -->\n### Page ${p.page}\n${safeContent}`);
	}
	return parts.join("\n\n");
}

function buildPdfDocumentOptions(
	source: { data: Uint8Array } | { range: R2PdfRangeTransport; length: number; chunkSize: number },
) {
	const base = {
		verbosity: VerbosityLevel.ERRORS,
		useSystemFonts: true,
		useWasm: false,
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
 * Fast-paths clean text with zero allocations and slices contiguous runs when stripping.
 */
export function sanitizeExtractedText(text: string): string {
	let firstBad = -1;
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if ((code < 0x20 || code === 0x7f) && isDisallowedControlCode(code)) {
			firstBad = i;
			break;
		}
	}
	if (firstBad === -1) {
		return text;
	}
	const parts: string[] = [];
	let sliceStart = 0;
	for (let i = firstBad; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if ((code < 0x20 || code === 0x7f) && isDisallowedControlCode(code)) {
			if (i > sliceStart) {
				parts.push(text.slice(sliceStart, i));
			}
			sliceStart = i + 1;
		}
	}
	if (sliceStart < text.length) {
		parts.push(text.slice(sliceStart));
	}
	return parts.join("");
}

/**
 * Truncates a string to at most `maxChars` UTF-16 code units without splitting
 * a surrogate pair (avoiding lone high surrogates).
 */
export function truncateUtf16Safe(text: string, maxChars: number): string {
	if (maxChars <= 0) return "";
	if (text.length <= maxChars) return text;
	let end = maxChars;
	if (isHighSurrogate(text.charCodeAt(end - 1))) {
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
	if (s > 0 && s < text.length && isLowSurrogate(text.charCodeAt(s))) {
		s++;
	}
	if (e > s && e < text.length && isHighSurrogate(text.charCodeAt(e - 1))) {
		e--;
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
			} else if (end > offset && isHighSurrogate(text.charCodeAt(end - 1))) {
				end--;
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
	const sanitized = sanitizeExtractedText(markdown);
	const normalized = sanitized.includes("\r") ? sanitized.replace(/\r\n/g, "\n") : sanitized;
	const matches: Array<{ page: number; index: number; length: number }> = [];

	const useMarkers = normalized.includes(PDF_PAGE_MARKER_LINE_PREFIX);
	const regex = new RegExp(
		useMarkers ? PDF_PAGE_MARKER_REGEX.source : LEGACY_PAGE_HEADING_REGEX.source,
		useMarkers ? PDF_PAGE_MARKER_REGEX.flags : LEGACY_PAGE_HEADING_REGEX.flags,
	);

	let match: RegExpExecArray | null;
	while ((match = regex.exec(normalized)) !== null) {
		const page = Number(match[1]);
		if (Number.isInteger(page) && page >= 1) {
			matches.push({ page, index: match.index, length: match[0].length });
		}
	}

	if (matches.length === 0 && useMarkers) {
		// Fall back to legacy heading matching if marker prefix appeared only inside body text
		const legacyRegex = new RegExp(
			LEGACY_PAGE_HEADING_REGEX.source,
			LEGACY_PAGE_HEADING_REGEX.flags,
		);
		while ((match = legacyRegex.exec(normalized)) !== null) {
			const page = Number(match[1]);
			if (Number.isInteger(page) && page >= 1) {
				matches.push({ page, index: match.index, length: match[0].length });
			}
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
): SlicedPdfPagesResult {
	const sortedPages = [...doc.pages].sort((a, b) => a.page - b.page);
	const maxPageNumber = sortedPages.length > 0 ? sortedPages[sortedPages.length - 1].page : 0;
	const totalPages = Math.max(maxPageNumber, options?.totalPagesOverride ?? 0);
	const rawStart = options?.startPage ?? 1;
	const maxChars = Math.max(1000, Math.min(options?.maxChars ?? 20000, 60000));
	const rawCharOffset = options?.charOffset ?? 0;
	const startCharOffset = Number.isInteger(rawCharOffset) && rawCharOffset > 0 ? rawCharOffset : 0;

	if (totalPages === 0) {
		const metadataBudget = Math.min(MAX_METADATA_CHARS, Math.floor(maxChars * 0.25));
		const metadata =
			doc.metadata && startCharOffset === 0
				? doc.metadata.length > metadataBudget
					? `${truncateUtf16Safe(doc.metadata, metadataBudget)}\n... [metadata truncated]`
					: doc.metadata
				: "";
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

	if (rawStart > totalPages) {
		return {
			totalPages,
			startPage: rawStart,
			endPage: totalPages,
			includedEndPage: 0,
			truncated: false,
			nextPage: null,
			outOfRange: true,
			metadata: "",
			content: "",
		};
	}

	const startPage = Math.max(1, rawStart);
	const requestedEnd = options?.endPage ?? totalPages;
	const clampedEnd = Math.min(totalPages, Math.max(startPage, requestedEnd));

	const metadataBudget = Math.min(MAX_METADATA_CHARS, Math.floor(maxChars * 0.25));
	let metadata = "";
	if (startPage === 1 && startCharOffset === 0 && doc.metadata) {
		metadata =
			doc.metadata.length > metadataBudget
				? `${truncateUtf16Safe(doc.metadata, metadataBudget)}\n... [metadata truncated]`
				: doc.metadata;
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
		const actualStart =
			effectiveOffset > 0 &&
			effectiveOffset < p.content.length &&
			isLowSurrogate(p.content.charCodeAt(effectiveOffset))
				? effectiveOffset + 1
				: effectiveOffset;
		const pageHeader =
			actualStart > 0
				? `--- Page ${p.page} (from char ${actualStart}) ---\n`
				: `--- Page ${p.page} ---\n`;
		const pageBody =
			actualStart > 0
				? actualStart < p.content.length
					? p.content.slice(actualStart)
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
			const nextOffset = actualStart + clippedBody.length;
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

function escapeRegExpLiteral(str: string): string {
	return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildPageQueryMatcher(query: string): RegExp | null {
	const q = query.trim();
	if (!q) return null;
	const tokens = q.split(/\s+/).filter(Boolean);
	if (tokens.length === 0) return null;
	const pattern = tokens.map(escapeRegExpLiteral).join("\\s+");
	return new RegExp(pattern, "gi");
}

function findPageQueryMatches(
	text: string,
	matcher: RegExp,
): { matches: number; snippet: string } | null {
	matcher.lastIndex = 0;
	const first = matcher.exec(text);
	if (!first) return null;

	const firstIdx = first.index;
	const firstLen = Math.max(1, first[0].length);
	let count = 1;
	while (matcher.exec(text) !== null) {
		count++;
		if (matcher.lastIndex === firstIdx) break;
	}

	const start = Math.max(0, firstIdx - 80);
	const end = Math.min(text.length, firstIdx + firstLen + 140);
	const rawSnippet = sliceUtf16Safe(text, start, end).replace(/\s+/g, " ").trim();
	const snippet = `${start > 0 ? "..." : ""}${rawSnippet}${end < text.length ? "..." : ""}`;
	return { matches: count, snippet };
}

export function searchPdfPagesWindow(
	doc: ParsedPdfDocument,
	query: string,
	options?: {
		startPage?: number;
		endPage?: number;
		limit?: number;
	},
): PdfSearchWindowResult {
	const sortedPages = [...doc.pages].sort((a, b) => a.page - b.page);
	const totalPages = sortedPages.length > 0 ? sortedPages[sortedPages.length - 1].page : 0;
	const matcher = buildPageQueryMatcher(query);
	if (!matcher || totalPages === 0) {
		return {
			totalPages,
			searchedStartPage: 1,
			searchedEndPage: 0,
			nextSearchPage: null,
			truncated: false,
			outOfRange: false,
			matches: [],
		};
	}

	const rawStart = options?.startPage ?? 1;
	if (rawStart > totalPages) {
		return {
			totalPages,
			searchedStartPage: rawStart,
			searchedEndPage: rawStart - 1,
			nextSearchPage: null,
			truncated: false,
			outOfRange: true,
			matches: [],
		};
	}

	const startPage = Math.max(1, rawStart);
	const requestedEnd = options?.endPage ?? totalPages;
	const endPage = Math.min(totalPages, Math.max(startPage, requestedEnd));
	const safeLimit = Math.max(1, Math.min(options?.limit ?? 20, 50));

	const hits: PdfPageSearchMatch[] = [];
	let searchedEndPage = startPage - 1;
	let hitLimitEarly = false;

	for (const p of sortedPages) {
		if (p.page < startPage) continue;
		if (p.page > endPage) break;
		searchedEndPage = p.page;
		const found = findPageQueryMatches(p.content, matcher);
		if (!found) continue;
		hits.push({ page: p.page, matches: found.matches, snippet: found.snippet });
		if (hits.length >= safeLimit) {
			hitLimitEarly = true;
			break;
		}
	}

	if (!hitLimitEarly) {
		searchedEndPage = endPage;
	}

	const hasMorePages = searchedEndPage < totalPages;
	const nextSearchPage = hasMorePages ? searchedEndPage + 1 : null;
	const truncated = hitLimitEarly && searchedEndPage < endPage;

	return {
		totalPages,
		searchedStartPage: startPage,
		searchedEndPage,
		nextSearchPage,
		truncated,
		outOfRange: false,
		matches: hits,
	};
}

export function searchPdfPages(
	doc: ParsedPdfDocument,
	query: string,
	limit = 15,
): PdfPageSearchMatch[] {
	return searchPdfPagesWindow(doc, query, { limit }).matches;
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
		transport?.markDocLoaded();
		throwIfAborted();
		const totalPages = doc.numPages;

		const fullDocMode =
			!isRange &&
			options.extractAllIfPagesAtMost !== undefined &&
			totalPages <= options.extractAllIfPagesAtMost;

		// When searching an uncached large/long PDF, search incrementally page-by-page without caching full doc.
		if (options.query && !fullDocMode) {
			const matcher = buildPageQueryMatcher(options.query);
			const safeLimit = Math.max(1, Math.min(options.searchLimit ?? 20, 50));
			if (totalPages === 0 || !matcher) {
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

			const rawStart = options.startPage ?? 1;
			if (rawStart > totalPages) {
				return {
					kind: "searched",
					result: {
						totalPages,
						searchedStartPage: rawStart,
						searchedEndPage: rawStart - 1,
						nextSearchPage: null,
						extractedCharsInWindow: 0,
						matches: [],
						rangeRequests: transport?.rangeRequests ?? 0,
						rangeBytes: transport?.rangeBytes ?? 0,
						rangeBudgetReached: false,
						outOfRange: true,
					},
				};
			}

			const startPage = Math.max(1, rawStart);
			const maxPages = options.maxSearchPages ?? MAX_STREAMED_SEARCH_PAGES;
			const requestedEnd = options.endPage ?? totalPages;
			const endPage = Math.min(
				totalPages,
				Math.max(startPage, Math.min(requestedEnd, startPage + maxPages - 1)),
			);

			const matches: PdfPageSearchMatch[] = [];
			let searchedEndPage = startPage - 1;
			let extractedCharsInWindow = 0;
			let rangeBudgetReached = false;
			let hitLimitEarly = false;
			let processedInLoop = 0;

			for (let pageNum = startPage; pageNum <= endPage; pageNum++) {
				throwIfAborted();
				try {
					const page = await raceStop(doc.getPage(pageNum));
					try {
						const textContent = await raceStop(page.getTextContent());
						throwIfAborted();
						const text = layoutPdfTextItems(textContent.items, { pageRotate: page.rotate });
						searchedEndPage = pageNum;
						extractedCharsInWindow += text.replace(/\s+/g, "").length;

						const found = findPageQueryMatches(text, matcher);
						if (found) {
							matches.push({ page: pageNum, matches: found.matches, snippet: found.snippet });
							if (matches.length >= safeLimit) {
								hitLimitEarly = true;
								break;
							}
						}
					} finally {
						page.cleanup();
					}
					processedInLoop++;
					if (processedInLoop % PDF_CLEANUP_INTERVAL_PAGES === 0 && pageNum < endPage) {
						await doc.cleanup().catch(() => {});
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
					...(hitLimitEarly && searchedEndPage < endPage ? { truncated: true } : {}),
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
		if (!fullDocMode && rawStart > totalPages) {
			return {
				kind: "extracted",
				result: {
					totalPages,
					metadata: "",
					pages: [],
					fullDocumentExtracted: false,
					rangeRequests: transport?.rangeRequests ?? 0,
					rangeBytes: transport?.rangeBytes ?? 0,
					rangeBudgetReached: false,
					outOfRange: true,
				},
			};
		}

		const startPage = fullDocMode ? 1 : Math.max(1, rawStart);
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
		let processedInLoop = 0;

		for (let pageNum = startPage; pageNum <= endPage; pageNum++) {
			throwIfAborted();
			try {
				const page = await raceStop(doc.getPage(pageNum));
				try {
					const textContent = await raceStop(page.getTextContent());
					throwIfAborted();
					const text = layoutPdfTextItems(textContent.items, { pageRotate: page.rotate });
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
				processedInLoop++;
				if (processedInLoop % PDF_CLEANUP_INTERVAL_PAGES === 0 && pageNum < endPage) {
					await doc.cleanup().catch(() => {});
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
			// Wait briefly for unblocked range readers to settle loadingTask.promise cleanly
			// so destroyOnce() frees ChunkedStream/PDFWorker without triggering pdfjs's
			// mid-load pdfManagerReady() unhandled rejection.
			let settled = false;
			const settledPromise = loadingTask.promise
				.then(
					() => {
						settled = true;
					},
					() => {
						settled = true;
					},
				)
				.catch(() => {
					settled = true;
				});
			let settleTimer: ReturnType<typeof setTimeout> | undefined;
			try {
				await Promise.race([
					settledPromise,
					new Promise<void>((resolve) => {
						settleTimer = setTimeout(resolve, PRELOAD_SETTLE_WAIT_MS);
					}),
				]);
			} finally {
				if (settleTimer !== undefined) {
					clearTimeout(settleTimer);
				}
			}
			if (settled) {
				await destroyOnce();
			} else {
				void settledPromise.finally(() => {
					void destroyOnce();
				});
			}
		}
	}
}

export function arrayBufferToBase64(buffer: ArrayBuffer): string {
	const bytes = new Uint8Array(buffer);
	if (bytes.byteLength === 0) return "";
	const maybeNative = bytes as Uint8Array & { toBase64?: () => string };
	if (typeof maybeNative.toBase64 === "function") {
		return maybeNative.toBase64();
	}
	// Encode in 3-byte-aligned chunks directly to base64 to avoid allocating a full-size
	// intermediate binary string before calling btoa().
	const CHUNK_SIZE = 3 * 8192;
	const parts: string[] = [];
	for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
		const slice = bytes.subarray(i, Math.min(i + CHUNK_SIZE, bytes.length));
		parts.push(btoa(String.fromCharCode(...slice)));
	}
	return parts.join("");
}
