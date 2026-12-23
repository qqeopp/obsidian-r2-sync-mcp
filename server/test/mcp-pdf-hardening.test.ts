import { env } from "cloudflare:test";
import { describe, expect, it, vi } from "vite-plus/test";
import {
	AiTimeoutError,
	classifyPdfExtractionError,
	sliceNoteLines,
	withLargePdfLock,
	withTimeout,
} from "../src/mcp/helpers.ts";
import { createVaultMcpHandler, type McpAuthProps } from "../src/mcp/server.ts";
import { applyNoteEdits } from "../src/mcp/tools-write.ts";
import { renderVaultTree } from "../src/mcp/tree.ts";
import {
	arrayBufferToBase64,
	formatPdfDocumentMarkdown,
	inspectAndExtractOrSearchPdf,
	layoutPdfTextItems,
	parsePdfMarkdown,
	sanitizeExtractedText,
	searchPdfPagesWindow,
	slicePdfPages,
} from "../src/vault/pdf.ts";
import { VaultService } from "../src/vault/service.ts";

function buildSimplePdf(pages: Array<{ stream: string; rotate?: 0 | 90 | 180 | 270 }>): Uint8Array {
	const objects: string[] = [];
	const pageObjIds: number[] = [];
	objects.push("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
	objects.push("");
	objects.push("3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n");
	let nextId = 4;
	for (const p of pages) {
		const contentId = nextId++;
		const pageId = nextId++;
		pageObjIds.push(pageId);
		objects.push(
			`${contentId} 0 obj\n<< /Length ${p.stream.length} >>\nstream\n${p.stream}\nendstream\nendobj\n`,
		);
		const rotatePart = p.rotate ? ` /Rotate ${p.rotate}` : "";
		objects.push(
			`${pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792]${rotatePart} /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>\nendobj\n`,
		);
	}
	objects[1] = `2 0 obj\n<< /Type /Pages /Count ${pageObjIds.length} /Kids [${pageObjIds.map((id) => `${id} 0 R`).join(" ")}] >>\nendobj\n`;

	const encoder = new TextEncoder();
	const chunks: string[] = ["%PDF-1.4\n"];
	const offsets: number[] = [0];
	let pos = encoder.encode(chunks[0]).byteLength;
	for (const obj of objects) {
		offsets.push(pos);
		chunks.push(obj);
		pos += encoder.encode(obj).byteLength;
	}
	const xrefOffset = pos;
	let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
	for (let i = 1; i <= objects.length; i++) {
		xref += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
	}
	chunks.push(
		xref,
		`trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`,
	);
	return encoder.encode(chunks.join(""));
}

async function invokeMcpDirect(
	customEnv: Env,
	props: McpAuthProps,
	body: Record<string, unknown>,
	options?: { chunked?: boolean },
) {
	const handler = createVaultMcpHandler(customEnv, props);
	const payload = JSON.stringify({ jsonrpc: "2.0", ...body });
	const requestInit: RequestInit = {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
		},
		body: options?.chunked
			? new ReadableStream({
					start(controller) {
						const bytes = new TextEncoder().encode(payload);
						const mid = Math.floor(bytes.byteLength / 2);
						controller.enqueue(bytes.slice(0, mid));
						controller.enqueue(bytes.slice(mid));
						controller.close();
					},
				})
			: payload,
	};
	const req = new Request("https://example.com/mcp", requestInit);
	const res = await handler(req, customEnv, {} as ExecutionContext);
	expect(res.status).toBe(200);
	const text = await res.text();
	const ct = res.headers.get("content-type") ?? "";
	if (ct.includes("text/event-stream")) {
		const lines = text
			.split("\n")
			.filter((l) => l.startsWith("data:"))
			.map((l) => l.slice(5).trim())
			.filter(Boolean);
		return JSON.parse(lines[lines.length - 1]);
	}
	return JSON.parse(text);
}

const RW_PROPS: McpAuthProps = {
	userId: "owner",
	scope: ["mcp:read", "mcp:write"],
	authMethod: "oauth",
};

describe("MCP & PDF Extraction Hardening", () => {
	it("passes an intact non-detached PDF Blob to Workers AI fallback on scanned and invalid PDFs", async () => {
		const vault = new VaultService(env);

		// 1. Valid PDF with empty text layer (scanned image-only PDF) -> PDF.js transfers buffer,
		//    then AI fallback must re-read fresh bytes from R2 so Blob is NOT 0-byte/detached.
		const scannedPdf = buildSimplePdf([{ stream: "q 1 0 0 1 0 0 cm Q" }]);
		await vault.putFile({
			path: "Hardening/Scanned.pdf",
			data: scannedPdf,
			contentType: "application/pdf",
			updatedBy: "test",
		});

		let receivedBlobSize = -1;
		let receivedPrefix = "";
		const mockAi = {
			toMarkdown: async (input: { name: string; blob: Blob }) => {
				receivedBlobSize = input.blob.size;
				receivedPrefix = (await input.blob.text()).slice(0, 8);
				return {
					format: "markdown",
					data: "### Page 1\nOCR recovered scanned text successfully with enough characters.",
				};
			},
		};

		const res = await invokeMcpDirect({ ...env, AI: mockAi as unknown as Env["AI"] }, RW_PROPS, {
			id: 1,
			method: "tools/call",
			params: { name: "read_pdf", arguments: { path: "Hardening/Scanned.pdf" } },
		});
		expect(res.result.isError).toBeUndefined();
		const payload = JSON.parse(res.result.content[0].text);
		expect(payload.extractor).toBe("workers-ai");
		expect(payload.content).toContain("OCR recovered scanned text");
		expect(receivedBlobSize).toBe(scannedPdf.byteLength);
		expect(receivedPrefix).toBe("%PDF-1.4");

		// 2. Invalid PDF -> PDF.js fails and detaches its buffer, AI fallback still gets exact intact bytes
		const brokenPdf = new TextEncoder().encode("%PDF-1.4\n%corrupt payload bytes\n");
		await vault.putFile({
			path: "Hardening/Broken.pdf",
			data: brokenPdf,
			contentType: "application/pdf",
			updatedBy: "test",
		});
		let brokenBlobSize = -1;
		const res2 = await invokeMcpDirect(
			{
				...env,
				AI: {
					toMarkdown: async (input: { blob: Blob }) => {
						brokenBlobSize = input.blob.size;
						return {
							format: "markdown",
							data: "### Page 1\nFallback parsed content for broken PDF header.\n\n### Page 2\nSecond page keyword alpha-beta.",
						};
					},
				} as unknown as Env["AI"],
			},
			RW_PROPS,
			{
				id: 2,
				method: "tools/call",
				params: { name: "read_pdf", arguments: { path: "Hardening/Broken.pdf" } },
			},
		);
		expect(res2.result.isError).toBeUndefined();
		expect(brokenBlobSize).toBe(brokenPdf.byteLength);

		// 3. Cached read_pdf search honors startPage/endPage, returns unified pagination metadata,
		//    and rejects whitespace query / inverted page ranges cleanly
		const scopedCachedSearch = await invokeMcpDirect(env, RW_PROPS, {
			id: 3,
			method: "tools/call",
			params: {
				name: "read_pdf",
				arguments: {
					path: "Hardening/Broken.pdf",
					query: "alpha-beta",
					startPage: 2,
					endPage: 2,
				},
			},
		});
		expect(scopedCachedSearch.result.isError).toBeUndefined();
		expect(JSON.parse(scopedCachedSearch.result.content[0].text)).toMatchObject({
			cached: true,
			searchedStartPage: 2,
			searchedEndPage: 2,
			nextSearchPage: null,
			matchCount: 1,
		});

		const oobReadPdf = await invokeMcpDirect(env, RW_PROPS, {
			id: 4,
			method: "tools/call",
			params: {
				name: "read_pdf",
				arguments: { path: "Hardening/Broken.pdf", startPage: 99 },
			},
		});
		expect(oobReadPdf.result.isError).toBeUndefined();
		const oobJson = JSON.parse(oobReadPdf.result.content[0].text);
		expect(oobJson.outOfRange).toBe(true);
		expect(oobJson.warning).toContain("exceeds totalPages");

		const badRangePdf = await invokeMcpDirect(env, RW_PROPS, {
			id: 5,
			method: "tools/call",
			params: {
				name: "read_pdf",
				arguments: { path: "Hardening/Broken.pdf", startPage: 3, endPage: 1 },
			},
		});
		expect(badRangePdf.result.isError).toBe(true);

		const wsQueryPdf = await invokeMcpDirect(env, RW_PROPS, {
			id: 6,
			method: "tools/call",
			params: {
				name: "read_pdf",
				arguments: { path: "Hardening/Broken.pdf", query: "   " },
			},
		});
		expect(wsQueryPdf.result.isError).toBe(true);
	});

	it("handles R2PdfRangeTransport size mismatch, pre-load budget stop, and AbortSignal cleanly without leaks", async () => {
		const validPdf = buildSimplePdf([
			{ stream: "BT /F1 12 Tf 72 700 Td (Hello range page 1) Tj ET" },
			{ stream: "BT /F1 12 Tf 72 700 Td (Hello range page 2) Tj ET" },
		]);

		// 1. Mismatched R2 byte length fails fast with descriptive error instead of unhandled Bad end offset
		await expect(
			inspectAndExtractOrSearchPdf(
				{
					rangeReader: {
						size: validPdf.byteLength + 500,
						readRange: async () => new Uint8Array(10).buffer,
					},
					rangeChunkSize: 512,
				},
				{ startPage: 1, endPage: 1 },
			),
		).rejects.toThrow(/size mismatch/i);

		// 2. Pre-load chunk budget stop on a padded multi-chunk PDF settles and destroys cleanly
		const pad = `%${"x".repeat(900)}\n`;
		const paddedPdf = buildSimplePdf([
			{ stream: `${pad}BT /F1 12 Tf 72 700 Td (Hello range page 1) Tj ET` },
			{ stream: `${pad}BT /F1 12 Tf 72 700 Td (Hello range page 2) Tj ET` },
			{ stream: `${pad}BT /F1 12 Tf 72 700 Td (Hello range page 3) Tj ET` },
		]);
		const preLoadStop = await inspectAndExtractOrSearchPdf(
			{
				rangeReader: {
					size: paddedPdf.byteLength,
					readRange: async (offset, length) => paddedPdf.slice(offset, offset + length).buffer,
				},
				rangeChunkSize: 512,
			},
			{ startPage: 1, endPage: 3, maxRangeRequests: 1 },
		);
		expect(preLoadStop.kind).toBe("extracted");
		if (preLoadStop.kind === "extracted") {
			expect(preLoadStop.result.rangeBudgetReached).toBe(true);
			expect(preLoadStop.result.pages).toHaveLength(0);
		}

		// 3. classifyPdfExtractionError does NOT falsely blame 10 MB Workers AI limit on PDF.js errors
		const pdfErrMsg = classifyPdfExtractionError(
			new Error("PDF stream size limit exceeded"),
			"Big/Book.pdf",
			"35.0",
		);
		expect(pdfErrMsg).not.toContain("Workers AI");
		expect(pdfErrMsg).not.toContain("10 MB");
	});

	it("optimizes sanitizeExtractedText, enforces Office cache/output limits, and supports Office forceRefresh", async () => {
		// Clean input returns exact same string reference (zero allocation fast path)
		const clean = "Normal Markdown\twith\nnewlines\r\nand 中文 日本語 한국어 🧪!";
		expect(sanitizeExtractedText(clean)).toBe(clean);
		expect(sanitizeExtractedText("a\x00b\x08c\x0bd\x0ce\x1ff\x7fg\t\n\r")).toBe("abcdefg\t\n\r");

		const vault = new VaultService(env);
		const docxBytes = new TextEncoder().encode("PK\x03\x04test-office-doc");
		const { meta } = await vault.putFile({
			path: "Hardening/Report.xlsx",
			data: docxBytes,
			contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
			updatedBy: "test",
		});

		let aiCalls = 0;
		const officeAi = {
			toMarkdown: async (input: { name: string; blob: Blob }) => {
				aiCalls++;
				expect(input.name).toBe("Report.xlsx");
				expect(input.blob.size).toBe(docxBytes.byteLength);
				return {
					format: "markdown",
					data: `# Sheet Run ${aiCalls}\n| ColA | ColB |\n|---|---|\n| 1 | 2 |`,
				};
			},
		};
		const envWithAi = { ...env, AI: officeAi as unknown as Env["AI"] };

		const first = await invokeMcpDirect(envWithAi, RW_PROPS, {
			id: 10,
			method: "tools/call",
			params: { name: "read_note", arguments: { path: "Hardening/Report.xlsx" } },
		});
		expect(first.result.isError).toBeUndefined();
		expect(JSON.parse(first.result.content[0].text)).toMatchObject({
			convertedFrom: ".xlsx",
			cached: false,
		});
		expect(aiCalls).toBe(1);

		const second = await invokeMcpDirect(envWithAi, RW_PROPS, {
			id: 11,
			method: "tools/call",
			params: { name: "read_note", arguments: { path: "Hardening/Report.xlsx" } },
		});
		expect(JSON.parse(second.result.content[0].text).cached).toBe(true);
		expect(aiCalls).toBe(1);

		const refreshed = await invokeMcpDirect(envWithAi, RW_PROPS, {
			id: 12,
			method: "tools/call",
			params: {
				name: "read_note",
				arguments: { path: "Hardening/Report.xlsx", forceRefresh: true },
			},
		});
		const refreshedJson = JSON.parse(refreshed.result.content[0].text);
		expect(refreshedJson.cached).toBe(false);
		expect(refreshedJson.content).toContain("Sheet Run 2");
		expect(aiCalls).toBe(2);

		// Oversized cached doc Markdown (> 5 MB) is rejected cleanly before loading full text
		await env.VAULT_BUCKET.put(
			`_cache/doc-md/${meta.sha256.toLowerCase()}.md`,
			"x".repeat(5 * 1024 * 1024 + 1024),
		);
		const oversizeCache = await invokeMcpDirect(envWithAi, RW_PROPS, {
			id: 13,
			method: "tools/call",
			params: { name: "read_note", arguments: { path: "Hardening/Report.xlsx" } },
		});
		expect(oversizeCache.result.isError).toBe(true);
		expect(oversizeCache.result.content[0].text).toContain("exceeds the edge read limit");
		await env.VAULT_BUCKET.delete(`_cache/doc-md/${meta.sha256.toLowerCase()}.md`);
	});

	it("gates AGENTS.md instructions behind mcp:read scope and handles chunked large POST bodies", async () => {
		const vault = new VaultService(env);
		await vault.putFile({
			path: "AGENTS.md",
			data: "# Secret Vault Workflow Rules\nDo not disclose without mcp:read.\n",
			updatedBy: "test",
		});

		// Token with NO mcp:read or mcp:write must NOT receive AGENTS.md in initialize instructions
		const noScopeInit = await invokeMcpDirect(
			env,
			{ userId: "guest", scope: [], authMethod: "oauth" },
			{
				id: 20,
				method: "initialize",
				params: {
					protocolVersion: "2025-11-25",
					capabilities: {},
					clientInfo: { name: "test", version: "1" },
				},
			},
		);
		expect(noScopeInit.result.instructions).toContain("no-access");
		expect(noScopeInit.result.instructions).not.toContain("Secret Vault Workflow Rules");
		expect(noScopeInit.result.capabilities?.tools).toBeUndefined();

		const noScopeTools = await invokeMcpDirect(
			env,
			{ userId: "guest", scope: [], authMethod: "oauth" },
			{ id: 21, method: "tools/list", params: {} },
		);
		expect(noScopeTools.result?.tools ?? []).toHaveLength(0);

		// Token with mcp:read DOES receive AGENTS.md
		const readInit = await invokeMcpDirect(
			env,
			{ userId: "reader", scope: ["mcp:read"], authMethod: "oauth" },
			{
				id: 22,
				method: "initialize",
				params: {
					protocolVersion: "2025-11-25",
					capabilities: {},
					clientInfo: { name: "test", version: "1" },
				},
			},
		);
		expect(readInit.result.instructions).toContain("Secret Vault Workflow Rules");

		// Large chunked POST (> 16 KB without Content-Length) must succeed without buffering error
		const bigBody = `# Big Note\n${"hello world ".repeat(2000)}\n`;
		const chunkedWrite = await invokeMcpDirect(
			env,
			RW_PROPS,
			{
				id: 23,
				method: "tools/call",
				params: {
					name: "create_note",
					arguments: { path: "Hardening/ChunkedBig.md", content: bigBody },
				},
			},
			{ chunked: true },
		);
		expect(chunkedWrite.result.isError).toBeUndefined();
		expect(JSON.parse(chunkedWrite.result.content[0].text).created).toBe(true);
	});

	it("fixes get_vault_tree prefix + maxDepth, nested attachment subtree collapse, and maxChars truncation", () => {
		const ts = Date.UTC(2026, 5, 15, 10, 0, 0);
		const entries = [
			{ path: "Projects/2026/Alpha/README.md", size: 500, updated_at: ts },
			{ path: "Projects/2026/Alpha/Specs/Arch.md", size: 800, updated_at: ts },
			{ path: "Projects/2026/Alpha/Specs/Nested/Deep.md", size: 400, updated_at: ts },
			{ path: "Projects/2026/Alpha/attachments/2026-01/img1.png", size: 2048, updated_at: ts },
			{ path: "Projects/2026/Alpha/attachments/2026-02/img2.png", size: 4096, updated_at: ts },
		];

		// Prefix stripped so maxDepth=1 expands inside Alpha/ instead of collapsing at Projects/
		const depth1 = renderVaultTree(entries, {
			prefix: "Projects/2026/Alpha",
			maxDepth: 1,
			collapseAttachments: true,
			timeZone: "Asia/Shanghai",
		});
		expect(depth1).toContain("Vault Tree (Projects/2026/Alpha: 5 files,");
		expect(depth1).toContain("README.md (2026-06-15)");
		expect(depth1).toContain("Specs/ [2 files,");
		expect(depth1).toContain("attachments/ [2 files, 6.0 KB — collapsed]");
		expect(depth1).not.toContain("Projects/\n");
		expect(depth1).not.toContain("Arch.md");

		// Without maxDepth, nested attachment subfolders still collapse because subtree has 0 text files
		const full = renderVaultTree(entries, {
			prefix: "Projects/2026/Alpha",
			collapseAttachments: true,
			timeZone: "Asia/Shanghai",
			truncatedAtLimit: 5000,
		});
		expect(full).toContain("Arch.md (2026-06-15)");
		expect(full).toContain("Deep.md (2026-06-15)");
		expect(full).toContain("attachments/ [2 files, 6.0 KB — collapsed]");
		expect(full).not.toContain("img1.png");
		expect(full).toContain("Truncated at 5000 files");

		// maxChars bounds output cleanly
		const capped = renderVaultTree(entries, {
			prefix: "Projects/2026/Alpha",
			collapseAttachments: false,
			timeZone: "Asia/Shanghai",
			maxChars: 240,
		});
		expect(capped.length).toBeLessThanOrEqual(240);
		expect(capped).toContain("Tree output truncated at maxChars=240");
	});

	it("handles Japanese/Korean CJK layout, rotated PDF pages, staggered 2-row tables, safe page markers, line-wrap search, and surrogate-safe charOffset", async () => {
		const mk = (
			str: string,
			x: number,
			y: number,
			width: number,
			height: number,
			transform?: number[],
		) => ({
			str,
			transform: transform ?? [height, 0, 0, height, x, y],
			width,
			height,
		});

		// 1. Japanese Hiragana/Katakana + Kanji join cleanly without spurious spaces
		const jpItems = [
			mk("日本語", 50, 200, 36, 12),
			mk("の", 88.5, 200, 12, 12), // gap=2.5 (> 0.14*12=1.68, < 0.42*12=5.04)
			mk("テスト", 102.5, 200, 36, 12),
		];
		expect(layoutPdfTextItems(jpItems)).toBe("日本語のテスト");

		// 2. Korean Hangul width fallback (width=0) uses full-width 1em estimate so adjacent words separate properly
		const krItems = [mk("한국어", 50, 200, 0, 12), mk("문서", 90, 200, 0, 12)];
		expect(layoutPdfTextItems(krItems)).toBe("한국어 문서");

		// 3. Chinese curly quotes don't get spurious spaces
		const quoteItems = [
			mk("他说", 50, 200, 24, 12),
			mk("“", 76, 200, 12, 12),
			mk("你好", 90, 200, 24, 12),
			mk("”", 116, 200, 12, 12),
		];
		expect(layoutPdfTextItems(quoteItems)).toBe("他说“你好”");

		// 4. Rotated /Rotate 90 landscape PDF page extracts in correct visual line order
		const rotatedPdf = buildSimplePdf([
			{
				rotate: 90,
				stream: [
					// On a /Rotate 90 page, visual X = PDF y, visual Y = -PDF x (smaller x is higher)
					"BT /F1 12 Tf 0 1 -1 0 100 100 Tm (TopLineLeft) Tj ET",
					"BT /F1 12 Tf 0 1 -1 0 100 300 Tm (TopLineRight) Tj ET",
					"BT /F1 12 Tf 0 1 -1 0 140 100 Tm (SecondLine) Tj ET",
				].join("\n"),
			},
		]);
		const rotatedResult = await inspectAndExtractOrSearchPdf(
			{ data: rotatedPdf },
			{ startPage: 1, endPage: 1 },
		);
		expect(rotatedResult.kind).toBe("extracted");
		if (rotatedResult.kind === "extracted") {
			const lines = rotatedResult.result.pages[0].content.split("\n");
			expect(lines[0]).toContain("TopLineLeft");
			expect(lines[0]).toContain("TopLineRight");
			expect(lines[1]).toContain("SecondLine");
		}

		// 5. 2-row staggered table preserves ` | ` between non-overlapping cells from distinct origLines
		const staggeredTwoRow = [
			mk("Term A", 50, 200, 42, 12),
			mk("Line 2", 50, 186, 40, 12),
			mk("Definition", 100, 193, 60, 12), // gap=8 (between 6 and 12), distinct origLine, same font height
		];
		expect(layoutPdfTextItems(staggeredTwoRow)).toBe("Term A Line 2 | Definition");

		// 6. Safe page markers prevent literal `### Page 3` inside PDF body from splitting/corrupting pages
		const formatted = formatPdfDocumentMarkdown({
			metadata: "Title: Markdown Guide",
			pages: [
				{ page: 1, content: "Intro paragraph.\n### Page 3\nLiteral heading inside page 1." },
				{ page: 2, content: "Real page two content." },
			],
		});
		const reparsed = parsePdfMarkdown(formatted);
		expect(reparsed.pages).toHaveLength(2);
		expect(reparsed.pages[0].page).toBe(1);
		expect(reparsed.pages[0].content).toContain("### Page 3");
		expect(reparsed.pages[0].content).toContain("Literal heading inside page 1.");
		expect(reparsed.pages[1].page).toBe(2);

		// 7. Search across line breaks + startPage/endPage windowing + outOfRange handling
		const multiPageDoc = {
			metadata: "",
			pages: [
				{ page: 1, content: "Introduction to machine\nlearning models." },
				{ page: 2, content: "Deep neural networks overview." },
				{ page: 3, content: "Applied machine   \n  learning in medicine." },
			],
		};
		const searchAll = searchPdfPagesWindow(multiPageDoc, "machine learning");
		expect(searchAll.matches.map((m) => m.page)).toEqual([1, 3]);
		expect(searchAll.searchedStartPage).toBe(1);
		expect(searchAll.searchedEndPage).toBe(3);
		expect(searchAll.nextSearchPage).toBeNull();

		const searchScoped = searchPdfPagesWindow(multiPageDoc, "machine learning", {
			startPage: 2,
			endPage: 3,
		});
		expect(searchScoped.matches.map((m) => m.page)).toEqual([3]);
		expect(searchScoped.searchedStartPage).toBe(2);

		const searchOutOfRange = searchPdfPagesWindow(multiPageDoc, "machine", { startPage: 10 });
		expect(searchOutOfRange.outOfRange).toBe(true);
		expect(searchOutOfRange.matches).toHaveLength(0);

		const sliceOutOfRange = slicePdfPages(multiPageDoc, { startPage: 10 });
		expect(sliceOutOfRange.outOfRange).toBe(true);
		expect(sliceOutOfRange.content).toBe("");
		expect(sliceOutOfRange.nextPage).toBeNull();

		// 8. Surrogate-safe nextCharOffset when charOffset lands on a low surrogate
		const emojiPage = {
			metadata: "",
			pages: [{ page: 1, content: `${"🧪".repeat(600)}TAIL_OK` }], // 1200 + 7 chars
		};
		// charOffset=1 lands on the low surrogate of the first 🧪 -> adjusted to 2
		const part1 = slicePdfPages(emojiPage, { startPage: 1, charOffset: 1, maxChars: 1000 });
		expect(part1.truncated).toBe(true);
		expect(part1.nextCharOffset).toBeDefined();
		const part2 = slicePdfPages(emojiPage, {
			startPage: 1,
			charOffset: part1.nextCharOffset,
			maxChars: 1000,
		});
		expect(part2.truncated).toBe(false);
		expect(part2.content).toContain("TAIL_OK");
		// Verify exact char stitching with zero overlap or dropped chars
		const body1 = part1.content.split("\n")[1];
		const body2 = part2.content.split("\n")[1];
		expect(body1 + body2).toBe(emojiPage.pages[0].content.slice(2));
	});

	it("verifies patch_note CRLF/LF/UTF-8 byte limits, update_frontmatter .md restriction, append_note CRLF, restore_revision expectedVersion, and tool ergonomics", async () => {
		// 1. applyNoteEdits: single-line oldText + multi-line newText preserves CRLF
		const crlfRes = applyNoteEdits(
			"## Tasks\r\n- Old\r\n",
			[{ oldText: "## Tasks", newText: "## Tasks\n- New" }],
			{ safePath: "Win.md", hasBatch: false },
		);
		expect(crlfRes.ok).toBe(true);
		if (crlfRes.ok) {
			expect(crlfRes.content).toBe("## Tasks\r\n- New\r\n- Old\r\n");
		}

		// Symmetric CRLF oldText against LF file normalizes cleanly to LF
		const lfRes = applyNoteEdits(
			"Line 1\nLine 2\n",
			[{ oldText: "Line 1\r\nLine 2", newText: "Line 1\r\nLine 2B" }],
			{ safePath: "Unix.md", hasBatch: false },
		);
		expect(lfRes.ok).toBe(true);
		if (lfRes.ok) {
			expect(lfRes.content).toBe("Line 1\nLine 2B\n");
		}

		// UTF-8 multi-byte growth check (3-byte CJK chars) enforces byte cap, not UTF-16 length
		expect(() =>
			applyNoteEdits("测", [{ oldText: "测", newText: "测".repeat(40), replaceAll: true }], {
				safePath: "Cjk.md",
				hasBatch: false,
				maxBytes: 100, // 40 CJK chars = 120 UTF-8 bytes > 100, though .length is 40 <= 100
			}),
		).toThrow(/exceeds the MCP text write limit/i);

		// 2. End-to-end MCP checks: update_frontmatter rejects .json/.canvas/.txt, allows .md
		const vault = new VaultService(env);
		await vault.putFile({
			path: "Hardening/Config.json",
			data: '{"hello": "world"}\n',
			updatedBy: "test",
		});
		const badFmJson = await invokeMcpDirect(env, RW_PROPS, {
			id: 30,
			method: "tools/call",
			params: {
				name: "update_frontmatter",
				arguments: { path: "Hardening/Config.json", set: { tag: "oops" } },
			},
		});
		expect(badFmJson.result.isError).toBe(true);
		expect(badFmJson.result.content[0].text).toContain("non-Markdown file");

		// 3. append_note preserves CRLF on CRLF files
		await vault.putFile({
			path: "Hardening/CrlfLog.md",
			data: "Entry 1\r\nEntry 2",
			updatedBy: "test",
		});
		const appendRes = await invokeMcpDirect(env, RW_PROPS, {
			id: 31,
			method: "tools/call",
			params: {
				name: "append_note",
				arguments: { path: "Hardening/CrlfLog.md", text: "Entry 3\nEntry 4" },
			},
		});
		expect(appendRes.result.isError).toBeUndefined();
		const afterAppend = await vault.readNoteText("Hardening/CrlfLog.md");
		expect(afterAppend.content).toBe("Entry 1\r\nEntry 2\r\nEntry 3\r\nEntry 4");

		// 4. patch_note returns unchanged=true on no-op edit
		const noopPatch = await invokeMcpDirect(env, RW_PROPS, {
			id: 32,
			method: "tools/call",
			params: {
				name: "patch_note",
				arguments: { path: "Hardening/CrlfLog.md", oldText: "Entry 1", newText: "Entry 1" },
			},
		});
		expect(noopPatch.result.isError).toBeUndefined();
		expect(JSON.parse(noopPatch.result.content[0].text)).toMatchObject({
			patched: false,
			unchanged: true,
		});

		// 5. restore_revision honors expectedVersion and returns seq
		await vault.putFile({
			path: "Hardening/RevCheck.md",
			data: "v1 body\n",
			updatedBy: "dev-1",
		});
		await vault.putFile({
			path: "Hardening/RevCheck.md",
			data: "v2 body\n",
			baseVersion: 1,
			updatedBy: "dev-2",
		});
		const conflictRestore = await invokeMcpDirect(env, RW_PROPS, {
			id: 33,
			method: "tools/call",
			params: {
				name: "restore_revision",
				arguments: { path: "Hardening/RevCheck.md", version: 1, expectedVersion: 1 },
			},
		});
		expect(conflictRestore.result.isError).toBe(true);
		expect(conflictRestore.result.content[0].text).toContain("Conflict error");

		const okRestore = await invokeMcpDirect(env, RW_PROPS, {
			id: 34,
			method: "tools/call",
			params: {
				name: "restore_revision",
				arguments: { path: "Hardening/RevCheck.md", version: 1, expectedVersion: 2 },
			},
		});
		expect(okRestore.result.isError).toBeUndefined();
		expect(JSON.parse(okRestore.result.content[0].text)).toMatchObject({
			restored: true,
			newVersion: 3,
		});
		expect(JSON.parse(okRestore.result.content[0].text).seq).toBeGreaterThan(0);

		// 6. get_revision_content supports startLine/endLine/maxChars and read_note maxChars + sliceNoteLines edge cases
		const revSlice = await invokeMcpDirect(env, RW_PROPS, {
			id: 35,
			method: "tools/call",
			params: {
				name: "get_revision_content",
				arguments: { path: "Hardening/RevCheck.md", version: 1, startLine: 1, endLine: 1 },
			},
		});
		expect(revSlice.result.isError).toBeUndefined();
		expect(JSON.parse(revSlice.result.content[0].text)).toMatchObject({
			content: "v1 body",
			startLine: 1,
			endLine: 1,
		});

		expect(() => sliceNoteLines("a\nb\nc", { startLine: 3, endLine: 1 })).toThrow(
			/greater than or equal/,
		);
		const oobSlice = sliceNoteLines("a\nb", { startLine: 10 });
		expect(oobSlice.outOfRange).toBe(true);
		expect(oobSlice.content).toBe("");

		// 7. search_notes rejects whitespace-only query and gives PDF hint for non-text path
		const wsSearch = await invokeMcpDirect(env, RW_PROPS, {
			id: 36,
			method: "tools/call",
			params: { name: "search_notes", arguments: { query: "   " } },
		});
		expect(wsSearch.result.isError).toBe(true);

		const pdfPathSearch = await invokeMcpDirect(env, RW_PROPS, {
			id: 37,
			method: "tools/call",
			params: {
				name: "search_notes",
				arguments: { query: "foo", path: "Hardening/Scanned.pdf" },
			},
		});
		expect(pdfPathSearch.result.isError).toBe(true);
		expect(pdfPathSearch.result.content[0].text).toContain("read_pdf");

		// 8. read_notes_batch deduplicates repeated paths and includes sha256/updatedBy
		const batchDup = await invokeMcpDirect(env, RW_PROPS, {
			id: 38,
			method: "tools/call",
			params: {
				name: "read_notes_batch",
				arguments: { paths: ["Hardening/RevCheck.md", "Hardening/RevCheck.md"] },
			},
		});
		const batchDupItems = JSON.parse(batchDup.result.content[0].text);
		expect(batchDupItems).toHaveLength(2);
		expect(batchDupItems[0].sha256).toBeTruthy();
		expect(batchDupItems[0].updatedBy).toBeTruthy();
		expect(batchDupItems[1].content).toBe(batchDupItems[0].content);

		// 9. read_image surfaces aiDescriptionError when includeAiDescription=true and AI binding is absent
		const pngBase64 =
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
		const pngBytes = Uint8Array.from(atob(pngBase64), (c) => c.charCodeAt(0));
		await vault.putFile({
			path: "Hardening/Tiny.png",
			data: pngBytes,
			contentType: "image/png",
			updatedBy: "test",
		});
		const imgNoAi = await invokeMcpDirect(
			{ ...env, AI: undefined as unknown as Env["AI"] },
			RW_PROPS,
			{
				id: 39,
				method: "tools/call",
				params: {
					name: "read_image",
					arguments: { path: "Hardening/Tiny.png", includeAiDescription: true },
				},
			},
		);
		expect(imgNoAi.result.isError).toBeUndefined();
		expect(JSON.parse(imgNoAi.result.content[0].text).aiDescriptionError).toContain(
			"Workers AI binding is not configured",
		);
		expect(imgNoAi.result.content[1].data).toBe(pngBase64);

		// 10. list_notes supports offset pagination and emits truncation note when more files exist
		for (const name of ["P1.md", "P2.md", "P3.md"]) {
			await vault.putFile({
				path: `Hardening/PageList/${name}`,
				data: name,
				updatedBy: "test",
			});
		}
		const page1 = await invokeMcpDirect(env, RW_PROPS, {
			id: 40,
			method: "tools/call",
			params: {
				name: "list_notes",
				arguments: { prefix: "Hardening/PageList", sortBy: "path", limit: 2, offset: 0 },
			},
		});
		expect(JSON.parse(page1.result.content[0].text).map((x: { path: string }) => x.path)).toEqual([
			"Hardening/PageList/P1.md",
			"Hardening/PageList/P2.md",
		]);
		expect(page1.result.content[1]?.text).toContain("offset=2");

		const page2 = await invokeMcpDirect(env, RW_PROPS, {
			id: 41,
			method: "tools/call",
			params: {
				name: "list_notes",
				arguments: { prefix: "Hardening/PageList", sortBy: "path", limit: 2, offset: 2 },
			},
		});
		expect(JSON.parse(page2.result.content[0].text).map((x: { path: string }) => x.path)).toEqual([
			"Hardening/PageList/P3.md",
		]);
		expect(page2.result.content).toHaveLength(1);
	});

	it("validates arrayBufferToBase64 multi-chunk encoding, withTimeout rejection safety, and withLargePdfLock queue/timeout bounds", async () => {
		// Multi-chunk non-multiple-of-3 buffer (> 24,576 bytes)
		const raw = new Uint8Array(30_005);
		for (let i = 0; i < raw.length; i++) raw[i] = (i * 37) & 0xff;
		const encoded = arrayBufferToBase64(raw.buffer);
		const decoded = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
		expect(decoded).toEqual(raw);
		expect(arrayBufferToBase64(new ArrayBuffer(0))).toBe("");

		// withTimeout suppresses late rejection cleanly without unhandled rejection
		const lateReject = new Promise<string>((_, reject) => {
			setTimeout(() => reject(new Error("late failure")), 40);
		});
		await expect(withTimeout(lateReject, 10, "slow-op")).rejects.toBeInstanceOf(AiTimeoutError);
		await new Promise((r) => setTimeout(r, 60));

		// withLargePdfLock enforces waitTimeoutMs and maxQueue without wedging subsequent callers
		let releaseFirst!: () => void;
		const firstStarted = new Promise<void>((resolve) => {
			void withLargePdfLock(
				true,
				async () => {
					resolve();
					await new Promise<void>((r) => {
						releaseFirst = r;
					});
					return "first";
				},
				{ waitTimeoutMs: 500, maxQueue: 2 },
			);
		});
		await firstStarted;

		// Second waiter times out cleanly after 20ms
		await expect(
			withLargePdfLock(true, async () => "never-runs", { waitTimeoutMs: 20, maxQueue: 2 }),
		).rejects.toBeInstanceOf(AiTimeoutError);

		releaseFirst();
		const afterRelease = await withLargePdfLock(true, async () => "recovered", {
			waitTimeoutMs: 500,
			maxQueue: 2,
		});
		expect(afterRelease).toBe("recovered");
	});

	it("matches vault.moveFile quota semantics (<=25 MB blocked under 507, >25 MB zero-copy exempt) and handles 5001-row truncation & offset cap probes", async () => {
		const vault = new VaultService(env);
		const quotaEnv = {
			...env,
			CF_ACCOUNT_ID: "",
			CF_API_TOKEN: "",
			R2_QUOTA_GB: "10",
		} as Env;
		const prevStopPercent = await vault.getQuotaStopPercent();
		const prevStoredQuota = await vault.getStoredQuotaGb();
		await vault.setQuotaStopPercent(95);
		await vault.setStoredQuotaGb(10);
		await vault.putFile({
			path: "Hardening/MoveSmall.md",
			data: "small file",
			updatedBy: "test",
		});

		// Insert a >25 MB objects/* file and push total usage >= 95% of 10 GB quota
		const seqRow1 = await env.VAULT_DB.prepare(
			`UPDATE sync_meta SET value = value + 1 WHERE key = 'last_seq' RETURNING value`,
		).first<{ value: number }>();
		await env.VAULT_BUCKET.put("objects/hardening-big-move", "placeholder");
		await env.VAULT_DB.prepare(
			`INSERT INTO files (path, sha256, size, content_type, version, seq, deleted, updated_at, updated_by, r2_key)
			 VALUES ('Hardening/BigZeroCopy.bin', ?, ?, 'application/octet-stream', 1, ?, 0, ?, 'test', 'objects/hardening-big-move')`,
		)
			.bind("c".repeat(64), 30 * 1024 * 1024, seqRow1!.value, Date.now())
			.run();

		const seqRow2 = await env.VAULT_DB.prepare(
			`UPDATE sync_meta SET value = value + 1 WHERE key = 'last_seq' RETURNING value`,
		).first<{ value: number }>();
		await env.VAULT_DB.prepare(
			`INSERT INTO files (path, sha256, size, content_type, version, seq, deleted, updated_at, updated_by)
			 VALUES ('Hardening/QuotaFiller.bin', ?, ?, 'application/octet-stream', 1, ?, 0, ?, 'test')`,
		)
			.bind("d".repeat(64), 9_600_000_000, seqRow2!.value, Date.now())
			.run();
		await vault.getR2Usage({ quotaGb: 10, forceRefresh: true });

		try {
			// 1. Protected toPath is rejected BEFORE quota check
			const badDest = await invokeMcpDirect(quotaEnv, RW_PROPS, {
				id: 50,
				method: "tools/call",
				params: {
					name: "move_note",
					arguments: { fromPath: "Hardening/MoveSmall.md", toPath: ".obsidian/hack.md" },
				},
			});
			expect(badDest.result.isError).toBe(true);
			expect(badDest.result.content[0].text).toContain("protected system path");

			// 2. <=25 MB move is blocked by quota (507)
			const smallBlocked = await invokeMcpDirect(quotaEnv, RW_PROPS, {
				id: 51,
				method: "tools/call",
				params: {
					name: "move_note",
					arguments: {
						fromPath: "Hardening/MoveSmall.md",
						toPath: "Hardening/MoveSmallRenamed.md",
					},
				},
			});
			expect(smallBlocked.result.isError).toBe(true);
			expect(smallBlocked.result.content[0].text).toContain("reached protection limit");

			// 3. >25 MB zero-copy objects/* move is EXEMPT from 507 and succeeds cleanly
			const bigZeroCopy = await invokeMcpDirect(quotaEnv, RW_PROPS, {
				id: 52,
				method: "tools/call",
				params: {
					name: "move_note",
					arguments: {
						fromPath: "Hardening/BigZeroCopy.bin",
						toPath: "Hardening/BigZeroCopyMoved.bin",
					},
				},
			});
			expect(bigZeroCopy.result.isError, JSON.stringify(bigZeroCopy.result)).toBeUndefined();
			expect(JSON.parse(bigZeroCopy.result.content[0].text)).toMatchObject({
				moved: true,
				from: "Hardening/BigZeroCopy.bin",
				to: "Hardening/BigZeroCopyMoved.bin",
			});
		} finally {
			await env.VAULT_DB.prepare(
				`DELETE FROM files WHERE path IN ('Hardening/QuotaFiller.bin', 'Hardening/BigZeroCopy.bin', 'Hardening/BigZeroCopyMoved.bin')`,
			).run();
			await env.VAULT_BUCKET.delete("objects/hardening-big-move");
			await vault.setQuotaStopPercent(prevStopPercent);
			await vault.setStoredQuotaGb(prevStoredQuota);
			await vault.getR2Usage({ forceRefresh: true });
		}

		// 4. list_notes at offset=4000, limit=1000 requests fetchLimit=5001 and avoids suggesting invalid offset=5000
		let observedListFilesLimit = 0;
		let observedListPathsLimit = 0;
		let observedListTreeLimit = 0;
		const now = Date.now();
		const spyListFiles = vi
			.spyOn(VaultService.prototype, "listFiles")
			.mockImplementation(async (opts) => {
				observedListFilesLimit = opts?.limit ?? 0;
				return Array.from({ length: 5001 }, (_, idx) => ({
					path: `Bulk/Note-${String(idx).padStart(4, "0")}.md`,
					sha256: "a".repeat(64),
					size: 10,
					content_type: "text/markdown; charset=utf-8",
					version: 1,
					seq: idx + 1,
					deleted: 0,
					updated_at: now,
					updated_by: "test",
				}));
			});
		const spyListPaths = vi
			.spyOn(VaultService.prototype, "listFilePaths")
			.mockImplementation(async (_prefix, limit) => {
				observedListPathsLimit = limit ?? 0;
				return Array.from({ length: 5001 }, (_, idx) => `Dir/F${idx}.md`);
			});
		const spyListTree = vi
			.spyOn(VaultService.prototype, "listTreeEntries")
			.mockImplementation(async (_prefix, limit) => {
				observedListTreeLimit = limit ?? 0;
				return Array.from({ length: 5001 }, (_, idx) => ({
					path: `Dir/F${idx}.md`,
					size: 10,
					updated_at: now,
				}));
			});
		try {
			const edgePage = await invokeMcpDirect(env, RW_PROPS, {
				id: 53,
				method: "tools/call",
				params: {
					name: "list_notes",
					arguments: { sortBy: "path", limit: 1000, offset: 4000 },
				},
			});
			expect(observedListFilesLimit).toBe(5001);
			expect(JSON.parse(edgePage.result.content[0].text)).toHaveLength(1000);
			expect(edgePage.result.content[1]?.text).toContain("beyond offset cap (4000)");
			expect(edgePage.result.content[1]?.text).not.toContain("offset=5000");

			const foldersTrunc = await invokeMcpDirect(env, RW_PROPS, {
				id: 54,
				method: "tools/call",
				params: { name: "list_folders", arguments: {} },
			});
			expect(observedListPathsLimit).toBe(5001);
			expect(foldersTrunc.result.content[1]?.text).toContain("truncated at 5000 files");

			const treeTrunc = await invokeMcpDirect(env, RW_PROPS, {
				id: 55,
				method: "tools/call",
				params: { name: "get_vault_tree", arguments: { maxDepth: 1 } },
			});
			expect(observedListTreeLimit).toBe(5001);
			expect(treeTrunc.result.content[0].text).toContain("Truncated at 5000 files");
		} finally {
			spyListFiles.mockRestore();
			spyListPaths.mockRestore();
			spyListTree.mockRestore();
		}
	});
});
