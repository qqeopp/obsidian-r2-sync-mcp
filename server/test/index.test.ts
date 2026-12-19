import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vite-plus/test";
import { sha256Hex } from "../src/auth/crypto.ts";
import { handleOAuthAuthorize } from "../src/auth/oauth.ts";
import { consumeRateLimitSlot, recordAuthFailure } from "../src/auth/rate-limit.ts";
import { createVaultMcpHandler } from "../src/mcp/server.ts";
import { createSyncRouter } from "../src/sync/routes.ts";
import { mergeFrontmatter, splitFrontmatter } from "../src/vault/frontmatter.ts";
import {
	layoutPdfTextItems,
	parsePdfMarkdown,
	sanitizeExtractedText,
	slicePdfPages,
	truncateUtf16Safe,
} from "../src/vault/pdf.ts";
import { VaultService } from "../src/vault/service.ts";
import {
	isMcpProtectedPath,
	normalizeVaultPath,
	sanitizeContentType,
	sanitizeDeviceId,
} from "../src/vault/types.ts";

const TEST_SYNC_TOKEN = "test-sync-token-0123456789abcdef";
const TEST_ADMIN_PASSWORD = "test-admin-password-0123456789ab";

const SYNC_HEADERS = {
	Authorization: `Bearer ${TEST_SYNC_TOKEN}`,
	"X-Device-Id": "test-desktop",
};

async function pkceChallenge(verifier: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
	return btoa(String.fromCharCode(...new Uint8Array(digest)))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=/g, "");
}

function extractSetCookie(res: Response): string {
	const setCookie = res.headers.get("set-cookie");
	if (!setCookie) return "";
	return setCookie.split(";")[0];
}

let authIpCounter = 10;

async function obtainOAuthAccessToken(options?: {
	scopes?: string[];
	clientIp?: string;
}): Promise<string> {
	const clientIp = options?.clientIp ?? `198.51.101.${++authIpCounter}`;
	const ipHeaders: Record<string, string> = { "CF-Connecting-IP": clientIp };
	const regRes = await SELF.fetch("https://example.com/oauth/register", {
		method: "POST",
		headers: { "Content-Type": "application/json", ...ipHeaders },
		body: JSON.stringify({
			client_name: "Vitest MCP Client",
			redirect_uris: ["http://127.0.0.1:43210/callback"],
			grant_types: ["authorization_code", "refresh_token"],
			response_types: ["code"],
			token_endpoint_auth_method: "none",
		}),
	});
	expect(regRes.status).toBe(201);
	const client = await regRes.json<{ client_id: string }>();

	const codeVerifier = "vitest-pkce-verifier-0123456789abcdef0123456789abcdef";
	const challenge = await pkceChallenge(codeVerifier);

	const authUrl = new URL("https://example.com/authorize");
	authUrl.searchParams.set("response_type", "code");
	authUrl.searchParams.set("client_id", client.client_id);
	authUrl.searchParams.set("redirect_uri", "http://127.0.0.1:43210/callback");
	// Even when client initially requests only mcp:read, consent page exposes mcp:write too
	authUrl.searchParams.set("scope", "mcp:read");
	authUrl.searchParams.set("state", "xyz123");
	authUrl.searchParams.set("code_challenge", challenge);
	authUrl.searchParams.set("code_challenge_method", "S256");

	const consentRes = await SELF.fetch(authUrl.toString(), { headers: ipHeaders });
	expect(consentRes.status).toBe(200);
	expect(consentRes.headers.get("x-frame-options")).toBe("DENY");
	expect(consentRes.headers.get("x-content-type-options")).toBe("nosniff");
	expect(consentRes.headers.get("referrer-policy")).toBe("no-referrer");
	expect(consentRes.headers.get("cache-control")).toBe("no-store");
	expect(consentRes.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
	expect(consentRes.headers.get("content-security-policy")).not.toContain("form-action");
	const html = await consentRes.text();
	expect(html).toContain('value="mcp:read"');
	expect(html).toContain('value="mcp:write"');
	expect(html).not.toContain("?checked=");
	expect(html).toMatch(/value="mcp:read"[\s\S]{0,80}\bchecked\b/);
	expect(html).toContain('id="decision-input"');
	expect(html).toContain('id="submit-status"');
	const handleMatch = html.match(/name="handle"\s+value="([^"]+)"/);
	expect(handleMatch).not.toBeNull();
	const handle = handleMatch![1];
	const cookie = extractSetCookie(consentRes);
	expect(cookie).toContain("=");

	// Missing cookie on POST /authorize returns friendly HTML error page
	const missingCookieRes = await SELF.fetch("https://example.com/authorize", {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded", ...ipHeaders },
		body: new URLSearchParams({
			handle,
			decision: "approve",
			password: TEST_ADMIN_PASSWORD,
		}).toString(),
	});
	expect(missingCookieRes.status).toBe(400);
	expect(missingCookieRes.headers.get("content-type")).toContain("text/html");
	expect(missingCookieRes.headers.get("x-frame-options")).toBe("DENY");
	expect(missingCookieRes.headers.get("cache-control")).toBe("no-store");
	expect(await missingCookieRes.text()).toContain("本次授权会话已失效");

	// Verify wrong password is rejected with 401 without minting a fresh handle
	const wrongForm = new URLSearchParams({
		handle,
		decision: "approve",
		password: "wrong-password-123456",
		scope: "mcp:read",
	});
	const wrongRes = await SELF.fetch("https://example.com/authorize", {
		method: "POST",
		headers: {
			"Content-Type": "application/x-www-form-urlencoded",
			Cookie: cookie,
			...ipHeaders,
		},
		body: wrongForm.toString(),
	});
	expect(wrongRes.status).toBe(401);
	const retryHtml = await wrongRes.text();
	const retryHandle = retryHtml.match(/name="handle"\s+value="([^"]+)"/)![1];
	expect(retryHandle).toBe(handle);
	const retryCookie = extractSetCookie(wrongRes) || cookie;

	// Approve with valid ADMIN_PASSWORD
	const approvedScopes = options?.scopes ?? ["mcp:read", "mcp:write"];
	const okForm = new URLSearchParams();
	okForm.set("handle", retryHandle);
	okForm.set("decision", "approve");
	okForm.set("password", TEST_ADMIN_PASSWORD);
	for (const s of approvedScopes) {
		okForm.append("scope", s);
	}

	const approveRes = await SELF.fetch("https://example.com/authorize", {
		method: "POST",
		headers: {
			"Content-Type": "application/x-www-form-urlencoded",
			Cookie: retryCookie,
			...ipHeaders,
		},
		body: okForm.toString(),
		redirect: "manual",
	});
	expect(approveRes.status).toBe(302);
	const redirectUrl = new URL(approveRes.headers.get("location")!);
	const code = redirectUrl.searchParams.get("code")!;
	expect(code).toBeTruthy();
	expect(redirectUrl.searchParams.get("state")).toBe("xyz123");

	const tokenRes = await SELF.fetch("https://example.com/oauth/token", {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded", ...ipHeaders },
		body: new URLSearchParams({
			grant_type: "authorization_code",
			code,
			redirect_uri: "http://127.0.0.1:43210/callback",
			client_id: client.client_id,
			code_verifier: codeVerifier,
		}).toString(),
	});
	expect(tokenRes.status).toBe(200);
	const tokens = await tokenRes.json<{ access_token: string }>();
	return tokens.access_token;
}

async function callMcp(token: string, body: Record<string, unknown>) {
	const res = await SELF.fetch("https://example.com/mcp", {
		method: "POST",
		headers: {
			Authorization: `Bearer ${token}`,
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
		},
		body: JSON.stringify({ jsonrpc: "2.0", ...body }),
	});
	expect(res.status).toBe(200);
	const contentType = res.headers.get("content-type") ?? "";
	const text = await res.text();
	if (contentType.includes("text/event-stream")) {
		const dataLines = text
			.split("\n")
			.filter((l) => l.startsWith("data:"))
			.map((l) => l.slice(5).trim())
			.filter(Boolean);
		return JSON.parse(dataLines[dataLines.length - 1]);
	}
	return JSON.parse(text);
}

describe("Obsidian Cloud Sync + Remote MCP", () => {
	it("returns service status on root", async () => {
		const res = await SELF.fetch("https://example.com/");
		expect(res.status).toBe(200);
		const json = await res.json<{ service: string; status: string }>();
		expect(json.service).toBe("obsidian-cloud-sync");
		expect(json.status).toBe("ok");
	});

	it("handles Sync API auth, delta seq, optimistic locking, tombstones, and revision restore", async () => {
		const unauth = await SELF.fetch("https://example.com/sync/status");
		expect(unauth.status).toBe(401);

		const createRes = await SELF.fetch(
			"https://example.com/sync/file?path=Daily/2026-11-20.md&baseVersion=0",
			{
				method: "PUT",
				headers: SYNC_HEADERS,
				body: "# Day 1\nInitial note\n",
			},
		);
		expect(createRes.status).toBe(200);
		const created = await createRes.json<{
			file: { version: number; seq: number };
			unchanged: boolean;
		}>();
		expect(created.unchanged).toBe(false);
		expect(created.file.version).toBe(1);
		const firstSeq = created.file.seq;

		// No-op write should not bump version or seq
		const noopRes = await SELF.fetch("https://example.com/sync/file?path=Daily/2026-11-20.md", {
			method: "PUT",
			headers: SYNC_HEADERS,
			body: "# Day 1\nInitial note\n",
		});
		const noopJson = await noopRes.json<{
			file: { version: number; seq: number };
			unchanged: boolean;
		}>();
		expect(noopJson.unchanged).toBe(true);
		expect(noopJson.file.seq).toBe(firstSeq);

		// Update with valid baseVersion=1
		const updateRes = await SELF.fetch(
			"https://example.com/sync/file?path=Daily/2026-11-20.md&baseVersion=1",
			{
				method: "PUT",
				headers: SYNC_HEADERS,
				body: "# Day 1\nUpdated note\n",
			},
		);
		expect(updateRes.status).toBe(200);
		const updated = await updateRes.json<{ file: { version: number; seq: number } }>();
		expect(updated.file.version).toBe(2);
		expect(updated.file.seq).toBeGreaterThan(firstSeq);

		// Stale baseVersion=1 must return 409 Conflict
		const conflictRes = await SELF.fetch(
			"https://example.com/sync/file?path=Daily/2026-11-20.md&baseVersion=1",
			{
				method: "PUT",
				headers: SYNC_HEADERS,
				body: "Stale overwrite",
			},
		);
		expect(conflictRes.status).toBe(409);

		// Incremental changes since firstSeq
		const changesRes = await SELF.fetch(`https://example.com/sync/changes?since=${firstSeq}`, {
			headers: SYNC_HEADERS,
		});
		const changes = await changesRes.json<{ changes: Array<{ path: string; version: number }> }>();
		expect(changes.changes.some((c) => c.path === "Daily/2026-11-20.md" && c.version === 2)).toBe(
			true,
		);

		// Soft delete propagates tombstone and archives v2
		const delRes = await SELF.fetch(
			"https://example.com/sync/file?path=Daily/2026-11-20.md&baseVersion=2",
			{
				method: "DELETE",
				headers: SYNC_HEADERS,
			},
		);
		expect(delRes.status).toBe(200);

		const afterDelGet = await SELF.fetch("https://example.com/sync/file?path=Daily/2026-11-20.md", {
			headers: SYNC_HEADERS,
		});
		expect(afterDelGet.status).toBe(404);

		// Restore revision v1
		const restoreRes = await SELF.fetch("https://example.com/sync/restore", {
			method: "POST",
			headers: { ...SYNC_HEADERS, "Content-Type": "application/json" },
			body: JSON.stringify({ path: "Daily/2026-11-20.md", version: 1 }),
		});
		expect(restoreRes.status).toBe(200);

		const restoredGet = await SELF.fetch("https://example.com/sync/file?path=Daily/2026-11-20.md", {
			headers: SYNC_HEADERS,
		});
		expect(restoredGet.status).toBe(200);
		expect(await restoredGet.text()).toBe("# Day 1\nInitial note\n");
	});

	it("protects /mcp with OAuth 2.1 and reflects AI edits in Sync API", async () => {
		const unauthMcp = await SELF.fetch("https://example.com/mcp", { method: "POST" });
		expect(unauthMcp.status).toBe(401);
		expect(unauthMcp.headers.get("www-authenticate")).toContain("oauth-protected-resource");

		const metaRes = await SELF.fetch(
			"https://example.com/.well-known/oauth-protected-resource/mcp",
		);
		expect(metaRes.status).toBe(200);
		const metaJson = await metaRes.json<{ scopes_supported: string[] }>();
		expect(metaJson.scopes_supported).toEqual(expect.arrayContaining(["mcp:read", "mcp:write"]));

		const token = await obtainOAuthAccessToken();

		const initResp = await callMcp(token, {
			id: 1,
			method: "initialize",
			params: {
				protocolVersion: "2025-03-26",
				capabilities: {},
				clientInfo: { name: "vitest", version: "1.0.0" },
			},
		});
		expect(initResp.result.serverInfo.name).toBe("obsidian-cloud-sync");

		const toolsListResp = await callMcp(token, {
			id: 100,
			method: "tools/list",
			params: {},
		});
		const listedTools = toolsListResp.result.tools as Array<{
			name: string;
			title?: string;
			annotations?: {
				title?: string;
				readOnlyHint?: boolean;
				destructiveHint?: boolean;
				idempotentHint?: boolean;
				openWorldHint?: boolean;
			};
		}>;
		const toolNames = listedTools.map((t) => t.name);
		const readOnlyToolNames = [
			"get_vault_stats",
			"list_folders",
			"get_vault_tree",
			"list_notes",
			"search_notes",
			"read_note",
			"read_notes_batch",
			"read_image",
			"read_pdf",
			"list_revisions",
			"get_revision_content",
		];
		const writeToolExpectations: Record<string, { destructive: boolean; idempotent: boolean }> = {
			create_note: { destructive: false, idempotent: false },
			update_note: { destructive: true, idempotent: false },
			upsert_note: { destructive: true, idempotent: true },
			patch_note: { destructive: false, idempotent: false },
			append_note: { destructive: false, idempotent: false },
			prepend_note: { destructive: false, idempotent: false },
			update_frontmatter: { destructive: false, idempotent: true },
			move_note: { destructive: true, idempotent: false },
			delete_note: { destructive: true, idempotent: true },
			restore_revision: { destructive: true, idempotent: false },
		};
		expect(toolNames).toEqual(
			expect.arrayContaining([...readOnlyToolNames, ...Object.keys(writeToolExpectations)]),
		);
		expect(toolNames).toHaveLength(21);

		const toolsByName = new Map(listedTools.map((t) => [t.name, t]));
		for (const name of readOnlyToolNames) {
			const tool = toolsByName.get(name);
			expect(tool?.title).toBeTruthy();
			expect(tool?.annotations).toEqual({
				title: tool?.title,
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			});
		}
		for (const [name, expected] of Object.entries(writeToolExpectations)) {
			const tool = toolsByName.get(name);
			expect(tool?.title).toBeTruthy();
			expect(tool?.annotations).toEqual({
				title: tool?.title,
				readOnlyHint: false,
				destructiveHint: expected.destructive,
				idempotentHint: expected.idempotent,
				openWorldHint: false,
			});
		}

		const createResp = await callMcp(token, {
			id: 2,
			method: "tools/call",
			params: {
				name: "create_note",
				arguments: {
					path: "AI/Meeting.md",
					content: "# Meeting\n- [ ] Draft spec\n",
				},
			},
		});
		expect(createResp.result.isError).toBeUndefined();
		const createdPayload = JSON.parse(createResp.result.content[0].text);
		expect(createdPayload.version).toBe(1);

		const patchResp = await callMcp(token, {
			id: 3,
			method: "tools/call",
			params: {
				name: "patch_note",
				arguments: {
					path: "AI/Meeting.md",
					oldText: "- [ ] Draft spec",
					newText: "- [x] Draft spec",
					expectedVersion: 1,
				},
			},
		});
		expect(patchResp.result.isError).toBeUndefined();
		const patchedPayload = JSON.parse(patchResp.result.content[0].text);
		expect(patchedPayload.version).toBe(2);

		// Upsert + frontmatter + prepend + batch read + stats + folders + revision content
		const upsertResp = await callMcp(token, {
			id: 5,
			method: "tools/call",
			params: {
				name: "upsert_note",
				arguments: {
					path: "AI/Summary.md",
					content: "Body line 1\n",
				},
			},
		});
		expect(upsertResp.result.isError).toBeUndefined();
		expect(JSON.parse(upsertResp.result.content[0].text).created).toBe(true);

		const fmResp = await callMcp(token, {
			id: 6,
			method: "tools/call",
			params: {
				name: "update_frontmatter",
				arguments: {
					path: "AI/Summary.md",
					set: { status: "active", tags: ["ai", "obsidian"] },
				},
			},
		});
		expect(fmResp.result.isError).toBeUndefined();

		const prependResp = await callMcp(token, {
			id: 7,
			method: "tools/call",
			params: {
				name: "prepend_note",
				arguments: {
					path: "AI/Summary.md",
					text: "## Top Callout\n",
				},
			},
		});
		expect(prependResp.result.isError).toBeUndefined();

		const readBatchResp = await callMcp(token, {
			id: 8,
			method: "tools/call",
			params: {
				name: "read_notes_batch",
				arguments: { paths: ["AI/Meeting.md", "AI/Summary.md", "Missing/Note.md"] },
			},
		});
		const batchItems = JSON.parse(readBatchResp.result.content[0].text);
		expect(batchItems).toHaveLength(3);
		expect(batchItems[1].content.startsWith("---\nstatus: active")).toBe(true);
		expect(batchItems[1].content).toContain("## Top Callout\nBody line 1");
		expect(batchItems[2].error).toContain("File not found");

		const statsResp = await callMcp(token, {
			id: 9,
			method: "tools/call",
			params: { name: "get_vault_stats", arguments: {} },
		});
		const statsJson = JSON.parse(statsResp.result.content[0].text);
		expect(statsJson.markdownFiles).toBeGreaterThanOrEqual(2);

		const foldersResp = await callMcp(token, {
			id: 10,
			method: "tools/call",
			params: { name: "list_folders", arguments: { prefix: "AI" } },
		});
		const foldersJson = JSON.parse(foldersResp.result.content[0].text);
		expect(
			foldersJson.some(
				(f: { folder: string; count: number }) => f.folder === "AI" && f.count === 2,
			),
		).toBe(true);

		const revContentResp = await callMcp(token, {
			id: 11,
			method: "tools/call",
			params: {
				name: "get_revision_content",
				arguments: { path: "AI/Meeting.md", version: 1 },
			},
		});
		expect(revContentResp.result.isError).toBeUndefined();
		expect(JSON.parse(revContentResp.result.content[0].text).content).toBe(
			"# Meeting\n- [ ] Draft spec\n",
		);

		// Protected .obsidian writes must be rejected
		const blockedResp = await callMcp(token, {
			id: 4,
			method: "tools/call",
			params: {
				name: "create_note",
				arguments: {
					path: ".obsidian/app.json",
					content: "{}",
				},
			},
		});
		expect(blockedResp.result.isError).toBe(true);

		// Obsidian Sync API sees AI's updated file immediately
		const syncGet = await SELF.fetch("https://example.com/sync/file?path=AI/Meeting.md", {
			headers: SYNC_HEADERS,
		});
		expect(syncGet.status).toBe(200);
		expect(syncGet.headers.get("X-Vault-Version")).toBe("2");
		expect(await syncGet.text()).toBe("# Meeting\n- [x] Draft spec\n");
	});

	it("handles multipart chunked uploads, abort, and HTTP Range downloads", async () => {
		const part1Size = 5 * 1024 * 1024;
		const totalSize = part1Size + 128;
		const fullBytes = new Uint8Array(totalSize);
		for (let i = 0; i < totalSize; i++) {
			fullBytes[i] = (i * 31) & 0xff;
		}
		const digestBuf = await crypto.subtle.digest("SHA-256", fullBytes);
		const sha256 = [...new Uint8Array(digestBuf)]
			.map((b) => b.toString(16).padStart(2, "0"))
			.join("");

		const startRes = await SELF.fetch("https://example.com/sync/multipart/start", {
			method: "POST",
			headers: { ...SYNC_HEADERS, "Content-Type": "application/json" },
			body: JSON.stringify({
				path: "Textbooks/large.pdf",
				contentType: "application/pdf",
				baseVersion: 0,
				sha256,
				size: totalSize,
			}),
		});
		expect(startRes.status).toBe(200);
		const started = await startRes.json<{
			unchanged: boolean;
			uploadId: string;
			partSize: number;
		}>();
		expect(started.unchanged).toBe(false);
		expect(started.uploadId).toBeTruthy();

		const part1Res = await SELF.fetch(
			`https://example.com/sync/multipart/part?path=${encodeURIComponent("Textbooks/large.pdf")}&uploadId=${encodeURIComponent(started.uploadId)}&partNumber=1`,
			{
				method: "PUT",
				headers: SYNC_HEADERS,
				body: fullBytes.subarray(0, part1Size),
			},
		);
		expect(part1Res.status).toBe(200);
		const part1 = await part1Res.json<{ partNumber: number; etag: string }>();

		const part2Res = await SELF.fetch(
			`https://example.com/sync/multipart/part?path=${encodeURIComponent("Textbooks/large.pdf")}&uploadId=${encodeURIComponent(started.uploadId)}&partNumber=2`,
			{
				method: "PUT",
				headers: SYNC_HEADERS,
				body: fullBytes.subarray(part1Size),
			},
		);
		expect(part2Res.status).toBe(200);
		const part2 = await part2Res.json<{ partNumber: number; etag: string }>();

		const completeRes = await SELF.fetch("https://example.com/sync/multipart/complete", {
			method: "POST",
			headers: { ...SYNC_HEADERS, "Content-Type": "application/json" },
			body: JSON.stringify({
				path: "Textbooks/large.pdf",
				uploadId: started.uploadId,
				parts: [part2, part1],
				sha256,
				contentType: "application/pdf",
				baseVersion: 0,
			}),
		});
		expect(completeRes.status).toBe(200);
		const completed = await completeRes.json<{
			file: { size: number; version: number; sha256: string };
		}>();
		expect(completed.file.size).toBe(totalSize);
		expect(completed.file.version).toBe(1);
		expect(completed.file.sha256).toBe(sha256);

		// Partial HTTP Range read
		const rangeRes = await SELF.fetch("https://example.com/sync/file?path=Textbooks/large.pdf", {
			headers: { ...SYNC_HEADERS, Range: "bytes=0-15" },
		});
		expect(rangeRes.status).toBe(206);
		expect(rangeRes.headers.get("Accept-Ranges")).toBe("bytes");
		expect(rangeRes.headers.get("Content-Range")).toBe(`bytes 0-15/${totalSize}`);
		const rangeBytes = new Uint8Array(await rangeRes.arrayBuffer());
		expect(rangeBytes).toEqual(fullBytes.subarray(0, 16));

		// Out-of-bounds range returns 416
		const badRangeRes = await SELF.fetch("https://example.com/sync/file?path=Textbooks/large.pdf", {
			headers: { ...SYNC_HEADERS, Range: "bytes=9999999-" },
		});
		expect(badRangeRes.status).toBe(416);

		// Matching sha256 short-circuits on multipart start
		const unchangedStartRes = await SELF.fetch("https://example.com/sync/multipart/start", {
			method: "POST",
			headers: { ...SYNC_HEADERS, "Content-Type": "application/json" },
			body: JSON.stringify({
				path: "Textbooks/large.pdf",
				sha256,
				size: totalSize,
			}),
		});
		expect(unchangedStartRes.status).toBe(200);
		expect((await unchangedStartRes.json<{ unchanged: boolean }>()).unchanged).toBe(true);

		// Stale baseVersion returns 409
		const conflictStartRes = await SELF.fetch("https://example.com/sync/multipart/start", {
			method: "POST",
			headers: { ...SYNC_HEADERS, "Content-Type": "application/json" },
			body: JSON.stringify({
				path: "Textbooks/large.pdf",
				baseVersion: 0,
				sha256: "0".repeat(64),
				size: 1024,
			}),
		});
		expect(conflictStartRes.status).toBe(409);

		// Abort flow works cleanly
		const abortStartRes = await SELF.fetch("https://example.com/sync/multipart/start", {
			method: "POST",
			headers: { ...SYNC_HEADERS, "Content-Type": "application/json" },
			body: JSON.stringify({
				path: "Textbooks/aborted.pdf",
				baseVersion: 0,
				size: 1024,
			}),
		});
		const abortStarted = await abortStartRes.json<{ uploadId: string }>();
		const abortRes = await SELF.fetch("https://example.com/sync/multipart/abort", {
			method: "POST",
			headers: { ...SYNC_HEADERS, "Content-Type": "application/json" },
			body: JSON.stringify({ path: "Textbooks/aborted.pdf", uploadId: abortStarted.uploadId }),
		});
		expect(abortRes.status).toBe(200);
		expect((await abortRes.json<{ aborted: boolean }>()).aborted).toBe(true);
	});

	it("supports read_image, cached read_pdf page slicing/search, and vault media stats via MCP", async () => {
		const token = await obtainOAuthAccessToken();

		// Tiny valid 1x1 transparent PNG
		const pngBase64 =
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
		const pngBytes = Uint8Array.from(atob(pngBase64), (c) => c.charCodeAt(0));

		const putPng = await SELF.fetch(
			"https://example.com/sync/file?path=Assets/dot.png&baseVersion=0",
			{
				method: "PUT",
				headers: { ...SYNC_HEADERS, "Content-Type": "image/png" },
				body: pngBytes,
			},
		);
		expect(putPng.status).toBe(200);

		const readNotePngResp = await callMcp(token, {
			id: 201,
			method: "tools/call",
			params: { name: "read_note", arguments: { path: "Assets/dot.png" } },
		});
		expect(JSON.parse(readNotePngResp.result.content[0].text).hint).toContain("read_image");

		const readImgResp = await callMcp(token, {
			id: 202,
			method: "tools/call",
			params: { name: "read_image", arguments: { path: "Assets/dot.png" } },
		});
		expect(readImgResp.result.isError).toBeUndefined();
		expect(readImgResp.result.content[0].type).toBe("text");
		expect(readImgResp.result.content[1]).toEqual({
			type: "image",
			data: pngBase64,
			mimeType: "image/png",
		});

		// Fake PDF bytes + pre-seeded R2 Markdown cache to test page slicing and search cleanly
		const pdfBytes = new TextEncoder().encode("%PDF-1.4\n%Mock PDF payload\n");
		const putPdf = await SELF.fetch(
			"https://example.com/sync/file?path=Slides/lecture1.pdf&baseVersion=0",
			{
				method: "PUT",
				headers: { ...SYNC_HEADERS, "Content-Type": "application/pdf" },
				body: pdfBytes,
			},
		);
		expect(putPdf.status).toBe(200);
		const pdfMeta = (await putPdf.json<{ file: { sha256: string } }>()).file;

		const cachedMarkdown = [
			"# lecture1.pdf",
			"## Metadata",
			"- Title=Biochemistry Lecture 1",
			"",
			"### Page 1",
			"Overview of enzymes and kinetics in cellular respiration.",
			"",
			"### Page 2",
			"Glycolysis converts glucose into pyruvate, yielding ATP and NADH.",
		].join("\n");

		const parsedDoc = parsePdfMarkdown(cachedMarkdown);
		expect(parsedDoc.pages).toHaveLength(2);
		expect(parsedDoc.metadata).toContain("Title=Biochemistry Lecture 1");

		await env.VAULT_BUCKET.put(`_cache/pdf-md/${pdfMeta.sha256}.md`, cachedMarkdown);

		const readNotePdfResp = await callMcp(token, {
			id: 203,
			method: "tools/call",
			params: { name: "read_note", arguments: { path: "Slides/lecture1.pdf" } },
		});
		expect(JSON.parse(readNotePdfResp.result.content[0].text).hint).toContain("read_pdf");

		const pdfPage1Resp = await callMcp(token, {
			id: 204,
			method: "tools/call",
			params: {
				name: "read_pdf",
				arguments: { path: "Slides/lecture1.pdf", startPage: 1, endPage: 1 },
			},
		});
		expect(pdfPage1Resp.result.isError).toBeUndefined();
		const page1Payload = JSON.parse(pdfPage1Resp.result.content[0].text);
		expect(page1Payload.cached).toBe(true);
		expect(page1Payload.totalPages).toBe(2);
		expect(page1Payload.nextPage).toBe(2);
		expect(page1Payload.content).toContain("Overview of enzymes");
		expect(page1Payload.content).not.toContain("pyruvate");

		const pdfSearchResp = await callMcp(token, {
			id: 205,
			method: "tools/call",
			params: {
				name: "read_pdf",
				arguments: { path: "Slides/lecture1.pdf", query: "glycolysis" },
			},
		});
		expect(pdfSearchResp.result.isError).toBeUndefined();
		const searchPayload = JSON.parse(pdfSearchResp.result.content[0].text);
		expect(searchPayload.matchCount).toBe(1);
		expect(searchPayload.matches[0].page).toBe(2);
		expect(searchPayload.matches[0].snippet).toContain("Glycolysis");

		const statsResp = await callMcp(token, {
			id: 206,
			method: "tools/call",
			params: { name: "get_vault_stats", arguments: {} },
		});
		const statsJson = JSON.parse(statsResp.result.content[0].text);
		expect(statsJson.pdfFiles).toBeGreaterThanOrEqual(1);
		expect(statsJson.imageFiles).toBeGreaterThanOrEqual(1);
	});

	it("handles /sync/move, /sync/revision, and /sync/ws real-time broadcasts", async () => {
		// Create v1 and overwrite with v2 so v1 is archived in revisions
		const put1 = await SELF.fetch(
			"https://example.com/sync/file?path=Notes/Original.md&baseVersion=0",
			{
				method: "PUT",
				headers: SYNC_HEADERS,
				body: "Base v1 line\n",
			},
		);
		expect(put1.status).toBe(200);

		const put2 = await SELF.fetch(
			"https://example.com/sync/file?path=Notes/Original.md&baseVersion=1",
			{
				method: "PUT",
				headers: SYNC_HEADERS,
				body: "Updated v2 line\n",
			},
		);
		expect(put2.status).toBe(200);

		// GET /sync/revision returns archived v1 text and revision headers
		const revRes = await SELF.fetch(
			"https://example.com/sync/revision?path=Notes/Original.md&version=1",
			{
				headers: SYNC_HEADERS,
			},
		);
		expect(revRes.status).toBe(200);
		expect(revRes.headers.get("X-Revision-Version")).toBe("1");
		expect(revRes.headers.get("X-Revision-Reason")).toBe("overwrite");
		expect(await revRes.text()).toBe("Base v1 line\n");

		// Stale expectedFromVersion on /sync/move returns 409
		const badMove = await SELF.fetch("https://example.com/sync/move", {
			method: "POST",
			headers: { ...SYNC_HEADERS, "Content-Type": "application/json" },
			body: JSON.stringify({
				fromPath: "Notes/Original.md",
				toPath: "Notes/Renamed.md",
				expectedFromVersion: 1,
			}),
		});
		expect(badMove.status).toBe(409);

		// Valid /sync/move moves server object without re-upload
		const moveRes = await SELF.fetch("https://example.com/sync/move", {
			method: "POST",
			headers: { ...SYNC_HEADERS, "Content-Type": "application/json" },
			body: JSON.stringify({
				fromPath: "Notes/Original.md",
				toPath: "Notes/Renamed.md",
				expectedFromVersion: 2,
			}),
		});
		expect(moveRes.status).toBe(200);
		const moveJson = await moveRes.json<{ to: { path: string; version: number } }>();
		expect(moveJson.to.path).toBe("Notes/Renamed.md");

		const destGet = await SELF.fetch("https://example.com/sync/file?path=Notes/Renamed.md", {
			headers: SYNC_HEADERS,
		});
		expect(destGet.status).toBe(200);
		expect(await destGet.text()).toBe("Updated v2 line\n");

		const srcGet = await SELF.fetch("https://example.com/sync/file?path=Notes/Original.md", {
			headers: SYNC_HEADERS,
		});
		expect(srcGet.status).toBe(404);

		// /sync/ws rejects unauthorized upgrade and rejects ?token= in URL query string
		const unauthWs = await SELF.fetch("https://example.com/sync/ws?deviceId=phone", {
			headers: { Upgrade: "websocket" },
		});
		expect(unauthWs.status).toBe(401);

		const tokenQueryWs = await SELF.fetch(
			`https://example.com/sync/ws?token=${TEST_SYNC_TOKEN}&deviceId=phone`,
			{
				headers: { Upgrade: "websocket" },
			},
		);
		expect(tokenQueryWs.status).toBe(401);

		// Request a 30s single-use WebSocket ticket and connect with ?ticket=
		const ticketRes = await SELF.fetch("https://example.com/sync/ws-ticket", {
			method: "POST",
			headers: { Authorization: `Bearer ${TEST_SYNC_TOKEN}`, "X-Device-Id": "phone" },
		});
		expect(ticketRes.status).toBe(200);
		const ticketJson = await ticketRes.json<{ ticket: string; expiresInSeconds: number }>();
		expect(ticketJson.ticket.length).toBeGreaterThanOrEqual(32);
		expect(ticketJson.expiresInSeconds).toBe(30);

		const wsRes = await SELF.fetch(
			`https://example.com/sync/ws?ticket=${encodeURIComponent(ticketJson.ticket)}`,
			{ headers: { Upgrade: "websocket" } },
		);
		expect(wsRes.status).toBe(101);
		const ws = wsRes.webSocket;
		expect(ws).toBeTruthy();
		ws!.accept();

		// Ticket must be single-use; replaying it returns 401
		const replayWs = await SELF.fetch(
			`https://example.com/sync/ws?ticket=${encodeURIComponent(ticketJson.ticket)}`,
			{ headers: { Upgrade: "websocket" } },
		);
		expect(replayWs.status).toBe(401);

		const received = new Promise<string>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("Timed out waiting for WS broadcast")), 3000);
			ws!.addEventListener("message", (ev) => {
				if (typeof ev.data === "string" && ev.data !== "pong") {
					clearTimeout(timer);
					resolve(ev.data);
				}
			});
		});

		const pushFromDesktop = await SELF.fetch(
			"https://example.com/sync/file?path=Realtime/Hello.md&baseVersion=0",
			{
				method: "PUT",
				headers: SYNC_HEADERS,
				body: "# Instant Push\n",
			},
		);
		expect(pushFromDesktop.status).toBe(200);

		const rawEvent = await received;
		const parsedEvent = JSON.parse(rawEvent) as {
			type: string;
			action: string;
			path: string;
			actor: string;
		};
		expect(parsedEvent.type).toBe("sync");
		expect(parsedEvent.action).toBe("put");
		expect(parsedEvent.path).toBe("Realtime/Hello.md");
		expect(parsedEvent.actor).toBe("test-desktop");

		ws!.close(1000, "test done");
	});

	it("enforces case-insensitive protected paths, CAS conflict protection, and bounded revision retention", async () => {
		expect(isMcpProtectedPath(".Obsidian/plugins/obsidian-cloud-sync/data.json")).toBe(true);
		expect(isMcpProtectedPath("OBSIDI~1/data.json")).toBe(true);
		expect(isMcpProtectedPath("_VERSIONS/foo.md")).toBe(true);
		expect(isMcpProtectedPath("Notes/hello.md")).toBe(false);

		const adsRes = await SELF.fetch(
			"https://example.com/sync/file?path=Notes/bad:ads.md&baseVersion=0",
			{
				method: "PUT",
				headers: SYNC_HEADERS,
				body: "blocked",
			},
		);
		expect(adsRes.status).toBe(400);

		// Concurrent CAS conflict check on D1 write
		const v1 = await SELF.fetch(
			"https://example.com/sync/file?path=Notes/HistoryCap.md&baseVersion=0",
			{
				method: "PUT",
				headers: SYNC_HEADERS,
				body: "v1\n",
			},
		);
		expect(v1.status).toBe(200);
		const stale = await SELF.fetch(
			"https://example.com/sync/file?path=Notes/HistoryCap.md&baseVersion=0",
			{
				method: "PUT",
				headers: SYNC_HEADERS,
				body: "stale\n",
			},
		);
		expect(stale.status).toBe(409);

		// 1. Rapid consecutive small overwrites from the SAME device within 10 minutes coalesce:
		// v2 archives v1 baseline; v3 & v4 from the same device within 10m coalesce v2/v3 cleanly.
		for (let i = 2; i <= 4; i++) {
			const r = await SELF.fetch(
				`https://example.com/sync/file?path=Notes/HistoryCap.md&baseVersion=${i - 1}`,
				{
					method: "PUT",
					headers: SYNC_HEADERS,
					body: `v${i}\n`,
				},
			);
			expect(r.status).toBe(200);
		}
		const coalescedRevRes = await SELF.fetch(
			"https://example.com/sync/revisions?path=Notes/HistoryCap.md&limit=50",
			{ headers: SYNC_HEADERS },
		);
		expect(coalescedRevRes.status).toBe(200);
		const coalescedRevs = await coalescedRevRes.json<{ revisions: Array<{ version: number }> }>();
		expect(coalescedRevs.revisions.map((r) => r.version)).toEqual([1]);

		// Large edit (>= 4096 bytes) from same device STILL creates a revision (v4 archived)
		const bigDeltaRes = await SELF.fetch(
			"https://example.com/sync/file?path=Notes/HistoryCap.md&baseVersion=4",
			{
				method: "PUT",
				headers: SYNC_HEADERS,
				body: "X".repeat(5000),
			},
		);
		expect(bigDeltaRes.status).toBe(200);

		// Cross-device overwrites always archive; test MAX_REVISIONS_PER_PATH = 30 cap cleanly
		for (let i = 6; i <= 35; i++) {
			const actor = i % 2 === 0 ? "device-a" : "device-b";
			const r = await SELF.fetch(
				`https://example.com/sync/file?path=Notes/HistoryCap.md&baseVersion=${i - 1}`,
				{
					method: "PUT",
					headers: { ...SYNC_HEADERS, "X-Device-Id": actor },
					body: `v${i}\n`,
				},
			);
			expect(r.status).toBe(200);
		}

		const listRev = await SELF.fetch(
			"https://example.com/sync/revisions?path=Notes/HistoryCap.md&limit=50",
			{
				headers: SYNC_HEADERS,
			},
		);
		expect(listRev.status).toBe(200);
		const revJson = await listRev.json<{ revisions: Array<{ version: number }> }>();
		expect(revJson.revisions).toHaveLength(30);
		expect(revJson.revisions[0].version).toBe(34);
		expect(revJson.revisions[29].version).toBe(5);
	});

	it("injects AGENTS.md workflow rules and vault timezone into MCP initialize instructions and stats", async () => {
		const token = await obtainOAuthAccessToken();

		const initBefore = await callMcp(token, {
			id: 301,
			method: "initialize",
			params: {
				protocolVersion: "2025-11-25",
				capabilities: {},
				clientInfo: { name: "TestClient", version: "1.0.0" },
			},
		});
		expect(initBefore.result?.instructions).toContain("Asia/Shanghai");
		expect(initBefore.result?.instructions).toContain("No AGENTS.md workflow guide found");

		// Upload AGENTS.md via normal sync API
		const agentsRes = await SELF.fetch(
			"https://example.com/sync/file?path=AGENTS.md&baseVersion=0",
			{
				method: "PUT",
				headers: SYNC_HEADERS,
				body: "# My Vault Rules\n- Put daily logs into Daily/YYYY-MM-DD.md\n- Never alter Archive/\n",
			},
		);
		expect(agentsRes.status).toBe(200);

		const initAfter = await callMcp(token, {
			id: 302,
			method: "initialize",
			params: {
				protocolVersion: "2025-11-25",
				capabilities: {},
				clientInfo: { name: "TestClient", version: "1.0.0" },
			},
		});
		expect(initAfter.result?.instructions).toContain("Asia/Shanghai");
		expect(initAfter.result?.instructions).toContain("Put daily logs into Daily/YYYY-MM-DD.md");
		expect(initAfter.result?.instructions).toContain("Never alter Archive/");

		const statsResp = await callMcp(token, {
			id: 303,
			method: "tools/call",
			params: { name: "get_vault_stats", arguments: {} },
		});
		const statsJson = JSON.parse(statsResp.result.content[0].text);
		expect(statsJson.timezone).toBe("Asia/Shanghai");
		expect(statsJson.recentFiles[0].updatedAtLocal).toContain("(Asia/Shanghai)");
	});

	it("maintains SQLite full-text search index across writes, moves, deletes, CJK substrings, multi-term queries, and lazy backfill", async () => {
		const token = await obtainOAuthAccessToken();

		// Seed notes via normal API (indexed eagerly in note_search_index)
		const putRes = await SELF.fetch(
			"https://example.com/sync/file?path=Notes/DeviceNotes.md&baseVersion=0",
			{
				method: "PUT",
				headers: SYNC_HEADERS,
				body: "# 同步测试\n今天使用苹果手机备份了重要学习资料。\n",
			},
		);
		expect(putRes.status).toBe(200);

		// CJK substring query ("苹果" inside "苹果手机") + multi-term AND query across path + content
		const cjkSearch = await callMcp(token, {
			id: 401,
			method: "tools/call",
			params: { name: "search_notes", arguments: { query: "手机" } },
		});
		const cjkHits = JSON.parse(cjkSearch.result.content[0].text) as Array<{
			path: string;
			matchType: string;
			matches?: Array<{ line: number; text: string }>;
		}>;
		expect(
			cjkHits.some(
				(h) =>
					h.path === "Notes/DeviceNotes.md" &&
					h.matchType === "content" &&
					h.matches?.some((m) => m.line === 2 && m.text.includes("苹果手机")),
			),
		).toBe(true);

		const multiTerm = await callMcp(token, {
			id: 402,
			method: "tools/call",
			params: { name: "search_notes", arguments: { query: "DeviceNotes 学习资料" } },
		});
		const multiHits = JSON.parse(multiTerm.result.content[0].text) as Array<{ path: string }>;
		expect(multiHits.some((h) => h.path === "Notes/DeviceNotes.md")).toBe(true);

		// Simulate pre-existing legacy file in D1 + R2 not yet in note_search_index -> lazy catch-up should index and match it
		const legacyText = "# Legacy Archive\nContains searchable heirloom token: quartz-phoenix-99.\n";
		const legacyBytes = new TextEncoder().encode(legacyText);
		await env.VAULT_BUCKET.put("vault/Archive/LegacyNote.md", legacyBytes);
		const seqRow = await env.VAULT_DB.prepare(
			`UPDATE sync_meta SET value = value + 1 WHERE key = 'last_seq' RETURNING value`,
		).first<{ value: number }>();
		await env.VAULT_DB.prepare(
			`INSERT INTO files (path, sha256, size, content_type, version, seq, deleted, updated_at, updated_by)
			 VALUES (?, ?, ?, 'text/markdown; charset=utf-8', 1, ?, 0, ?, 'legacy-import')`,
		)
			.bind(
				"Archive/LegacyNote.md",
				"0".repeat(64),
				legacyBytes.byteLength,
				seqRow!.value,
				Date.now(),
			)
			.run();

		const backfillSearch = await callMcp(token, {
			id: 403,
			method: "tools/call",
			params: { name: "search_notes", arguments: { query: "quartz-phoenix-99" } },
		});
		const backfillHits = JSON.parse(backfillSearch.result.content[0].text) as Array<{
			path: string;
			matchType: string;
		}>;
		expect(
			backfillHits.some((h) => h.path === "Archive/LegacyNote.md" && h.matchType === "content"),
		).toBe(true);

		// Move preserves index under new path and drops old path; delete removes index entry
		const moveRes = await SELF.fetch("https://example.com/sync/move", {
			method: "POST",
			headers: { ...SYNC_HEADERS, "Content-Type": "application/json" },
			body: JSON.stringify({
				fromPath: "Archive/LegacyNote.md",
				toPath: "Archive/MovedLegacy.md",
				expectedFromVersion: 1,
			}),
		});
		expect(moveRes.status).toBe(200);

		const afterMoveSearch = await callMcp(token, {
			id: 404,
			method: "tools/call",
			params: { name: "search_notes", arguments: { query: "quartz-phoenix-99" } },
		});
		const movedHits = JSON.parse(afterMoveSearch.result.content[0].text) as Array<{ path: string }>;
		expect(movedHits.map((h) => h.path)).toEqual(["Archive/MovedLegacy.md"]);

		const delRes = await SELF.fetch("https://example.com/sync/file?path=Archive/MovedLegacy.md", {
			method: "DELETE",
			headers: SYNC_HEADERS,
		});
		expect(delRes.status).toBe(200);

		const afterDelSearch = await callMcp(token, {
			id: 405,
			method: "tools/call",
			params: { name: "search_notes", arguments: { query: "quartz-phoenix-99" } },
		});
		const delHits = JSON.parse(afterDelSearch.result.content[0].text) as Array<{ path: string }>;
		expect(delHits).toEqual([]);
	});

	it("returns R2 usage from Cloudflare /r2/metrics when CF_API_TOKEN is set and falls back to D1 estimate otherwise", async () => {
		const res = await SELF.fetch("https://example.com/sync/r2-usage?refresh=1", {
			headers: SYNC_HEADERS,
		});
		expect(res.status).toBe(200);
		const d1Usage = await res.json<{
			source: string;
			usedBytes: number;
			freeQuotaBytes: number;
			filesBytes: number;
		}>();
		expect(d1Usage.source).toBe("d1-estimate");
		expect(d1Usage.freeQuotaBytes).toBe(10_000_000_000);
		expect(d1Usage.usedBytes).toBeGreaterThanOrEqual(d1Usage.filesBytes);

		const originalFetch = globalThis.fetch;
		globalThis.fetch = async (input) => {
			const url =
				typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("/r2/metrics")) {
				return new Response(
					JSON.stringify({
						success: true,
						result: {
							standard: {
								published: { objects: 143, payloadSize: 5_000_000_000 },
								uploaded: { objects: 1, payloadSize: 100_000_000 },
							},
						},
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			return originalFetch(input);
		};
		try {
			const svc = new VaultService(env);
			const cfUsage = await svc.getR2Usage({
				accountId: "test-account",
				apiToken: "fake-cf-token",
				forceRefresh: true,
			});
			expect(cfUsage.source).toBe("cloudflare-api");
			expect(cfUsage.usedBytes).toBe(5_100_000_000);
			expect(cfUsage.usedPercent).toBe(51);
			expect(cfUsage.objectCount).toBe(144);

			const customQuotaUsage = await svc.getR2Usage({
				accountId: "test-account",
				apiToken: "fake-cf-token",
				quotaGb: "20",
				forceRefresh: true,
			});
			expect(customQuotaUsage.freeQuotaBytes).toBe(20_000_000_000);
			expect(customQuotaUsage.usedPercent).toBe(25.5);

			const fallbackQuotaUsage = await svc.getR2Usage({
				accountId: "test-account",
				apiToken: "fake-cf-token",
				quotaGb: "invalid",
				forceRefresh: true,
			});
			expect(fallbackQuotaUsage.freeQuotaBytes).toBe(10_000_000_000);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("blocks MCP write tools when R2 usage reaches quotaStopPercent while still allowing delete_note", async () => {
		const token = await obtainOAuthAccessToken();

		const policyRes = await SELF.fetch("https://example.com/sync/r2-quota-policy", {
			method: "PUT",
			headers: { ...SYNC_HEADERS, "Content-Type": "application/json" },
			body: JSON.stringify({ quotaStopPercent: 95 }),
		});
		expect(policyRes.status).toBe(200);

		const createdBeforeLimit = await callMcp(token, {
			id: 501,
			method: "tools/call",
			params: { name: "create_note", arguments: { path: "QuotaTest.md", content: "ok" } },
		});
		expect(createdBeforeLimit.result.isError).toBeUndefined();

		// Simulate near-full R2 storage via D1 files size so refreshed usage hits >=95%
		const seqRow = await env.VAULT_DB.prepare(
			`UPDATE sync_meta SET value = value + 1 WHERE key = 'last_seq' RETURNING value`,
		).first<{ value: number }>();
		await env.VAULT_DB.prepare(
			`INSERT INTO files (path, sha256, size, content_type, version, seq, deleted, updated_at, updated_by)
			 VALUES ('Big/Video.mp4', ?, 9600000000, 'video/mp4', 1, ?, 0, ?, 'test')`,
		)
			.bind("a".repeat(64), seqRow!.value, Date.now())
			.run();

		// Force refresh cached R2 usage to pick up simulated 96%
		const refreshRes = await SELF.fetch("https://example.com/sync/r2-usage?refresh=1", {
			headers: SYNC_HEADERS,
		});
		expect(refreshRes.status).toBe(200);
		const refreshed = await refreshRes.json<{ usedPercent: number; quotaStopPercent: number }>();
		expect(refreshed.usedPercent).toBeGreaterThanOrEqual(95);
		expect(refreshed.quotaStopPercent).toBe(95);

		// MCP write should now be blocked
		const blockedWrite = await callMcp(token, {
			id: 502,
			method: "tools/call",
			params: { name: "create_note", arguments: { path: "QuotaBlocked.md", content: "blocked" } },
		});
		expect(blockedWrite.result.isError).toBe(true);
		expect(blockedWrite.result.content[0].text).toContain("reached protection limit (95%)");

		// delete_note remains allowed so space can be reclaimed
		const allowedDelete = await callMcp(token, {
			id: 503,
			method: "tools/call",
			params: { name: "delete_note", arguments: { path: "QuotaTest.md" } },
		});
		expect(allowedDelete.result.isError).toBeUndefined();

		// Raising quotaGb to 20 GB via r2-quota-policy lowers usage to ~48% and re-enables writes
		const raiseQuotaRes = await SELF.fetch("https://example.com/sync/r2-quota-policy", {
			method: "PUT",
			headers: { ...SYNC_HEADERS, "Content-Type": "application/json" },
			body: JSON.stringify({ quotaGb: 20 }),
		});
		expect(raiseQuotaRes.status).toBe(200);
		const raisedBody = await raiseQuotaRes.json<{ quotaGb: number; quotaStopPercent: number }>();
		expect(raisedBody.quotaGb).toBe(20);
		expect(raisedBody.quotaStopPercent).toBe(95);

		const usageAt20 = await SELF.fetch("https://example.com/sync/r2-usage?refresh=1", {
			headers: SYNC_HEADERS,
		});
		const usage20Json = await usageAt20.json<{ freeQuotaBytes: number; usedPercent: number }>();
		expect(usage20Json.freeQuotaBytes).toBe(20_000_000_000);
		expect(usage20Json.usedPercent).toBeLessThan(95);

		const unblockedWrite = await callMcp(token, {
			id: 504,
			method: "tools/call",
			params: { name: "create_note", arguments: { path: "QuotaUnblocked.md", content: "ok" } },
		});
		expect(unblockedWrite.result.isError).toBeUndefined();

		// Reset quotaGb back to 0 (server default 10 GB) and clean up simulated 9.6 GB test row
		const resetQuotaRes = await SELF.fetch("https://example.com/sync/r2-quota-policy", {
			method: "PUT",
			headers: { ...SYNC_HEADERS, "Content-Type": "application/json" },
			body: JSON.stringify({ quotaGb: 0 }),
		});
		expect(resetQuotaRes.status).toBe(200);
		const resetBody = await resetQuotaRes.json<{ quotaGb: number }>();
		expect(resetBody.quotaGb).toBe(10);

		await env.VAULT_DB.prepare(`DELETE FROM files WHERE path = 'Big/Video.mp4'`).run();
		await SELF.fetch("https://example.com/sync/r2-usage?refresh=1", { headers: SYNC_HEADERS });
	});

	it("returns full reads with optional line slicing, compact JSON, multi-match line-numbered search_notes, and AGENTS.md cache invalidation", async () => {
		const token = await obtainOAuthAccessToken();

		// R2 usage endpoint stays focused on R2 storage policy without AI context settings
		const usageBefore = await SELF.fetch("https://example.com/sync/r2-usage?refresh=1", {
			headers: SYNC_HEADERS,
		});
		const usageJson = await usageBefore.json<Record<string, unknown>>();
		expect(usageJson.mcpMaxReadChars).toBeUndefined();

		const badPolicyRes = await SELF.fetch("https://example.com/sync/r2-quota-policy", {
			method: "PUT",
			headers: { ...SYNC_HEADERS, "Content-Type": "application/json" },
			body: JSON.stringify({ mcpMaxReadChars: 1200 }),
		});
		expect(badPolicyRes.status).toBe(400);

		// Create a multi-line note
		const lines = Array.from({ length: 60 }, (_, idx) => `Line ${idx + 1}: ${"x".repeat(42)}`);
		const longContent = lines.join("\n");
		const created = await callMcp(token, {
			id: 601,
			method: "tools/call",
			params: { name: "create_note", arguments: { path: "Long/Report.md", content: longContent } },
		});
		expect(created.result.isError, JSON.stringify(created.result)).toBeUndefined();

		// Compact JSON check on list_notes & list_folders
		const listResp = await callMcp(token, {
			id: 602,
			method: "tools/call",
			params: { name: "list_notes", arguments: { prefix: "Long" } },
		});
		const listText = listResp.result.content[0].text;
		expect(listText).not.toContain("\n  ");
		expect(JSON.parse(listText)[0].path).toBe("Long/Report.md");

		const foldersResp = await callMcp(token, {
			id: 603,
			method: "tools/call",
			params: { name: "list_folders", arguments: {} },
		});
		expect(JSON.parse(foldersResp.result.content[0].text)).toEqual(
			expect.arrayContaining([{ folder: "Long", count: 1 }]),
		);

		// Default read_note & read_notes_batch return full content untrimmed
		const defaultRead = await callMcp(token, {
			id: 604,
			method: "tools/call",
			params: { name: "read_note", arguments: { path: "Long/Report.md" } },
		});
		const defaultPayload = JSON.parse(defaultRead.result.content[0].text);
		expect(defaultPayload.content).toBe(longContent);
		expect(defaultPayload.truncated).toBeUndefined();

		const batchRead = await callMcp(token, {
			id: 605,
			method: "tools/call",
			params: { name: "read_notes_batch", arguments: { paths: ["Long/Report.md"] } },
		});
		const batchItems = JSON.parse(batchRead.result.content[0].text);
		expect(batchItems[0].content).toBe(longContent);

		// Explicit startLine/endLine slices accurately with continuation hint
		const sliceRead = await callMcp(token, {
			id: 606,
			method: "tools/call",
			params: {
				name: "read_note",
				arguments: { path: "Long/Report.md", startLine: 25, endLine: 30 },
			},
		});
		const slicePayload = JSON.parse(sliceRead.result.content[0].text);
		expect(slicePayload.startLine).toBe(25);
		expect(slicePayload.endLine).toBe(30);
		expect(slicePayload.totalLines).toBe(60);
		expect(slicePayload.truncated).toBe(true);
		expect(slicePayload.content).toBe(lines.slice(24, 30).join("\n"));
		expect(slicePayload.hint).toContain("startLine=31");

		// Multi-match line-numbered search_notes (vault-wide + single-file path grep + R2 fallback)
		const grepLines = Array.from({ length: 40 }, (_, i) => `Row ${i + 1}`);
		grepLines[3] = "First alpha-token occurrence"; // line 4
		grepLines[4] = "Second alpha-token right below"; // line 5 (merges with line 4 hunk)
		grepLines[19] = "Middle alpha-token occurrence"; // line 20
		grepLines[34] = "Later alpha-token occurrence"; // line 35
		grepLines[37] = "Final alpha-token occurrence"; // line 38
		await callMcp(token, {
			id: 607,
			method: "tools/call",
			params: {
				name: "create_note",
				arguments: { path: "Long/GrepDoc.md", content: grepLines.join("\n") },
			},
		});

		const cappedSearch = await callMcp(token, {
			id: 608,
			method: "tools/call",
			params: {
				name: "search_notes",
				arguments: { query: "alpha-token", contextLines: 1, maxMatchesPerFile: 2 },
			},
		});
		const cappedHits = JSON.parse(cappedSearch.result.content[0].text);
		expect(cappedHits).toHaveLength(1);
		expect(cappedHits[0].totalMatches).toBe(5);
		expect(cappedHits[0].truncated).toBe(true);
		expect(cappedHits[0].matches).toHaveLength(2);
		expect(cappedHits[0].matches[0]).toMatchObject({ line: 4, startLine: 3, endLine: 6 });
		expect(cappedHits[0].matches[0].text).toContain("4: First alpha-token occurrence");
		expect(cappedHits[0].matches[0].text).toContain("5: Second alpha-token right below");
		expect(cappedHits[0].matches[1]).toMatchObject({ line: 20, startLine: 19, endLine: 21 });

		// Single-file search (path parameter) returns all merged hunks even when evicted from D1 search index
		await env.VAULT_DB.prepare(
			`DELETE FROM note_search_index WHERE path = 'Long/GrepDoc.md'`,
		).run();
		const singleFileSearch = await callMcp(token, {
			id: 609,
			method: "tools/call",
			params: {
				name: "search_notes",
				arguments: { query: "alpha-token", path: "Long/GrepDoc.md", contextLines: 1 },
			},
		});
		const singleHits = JSON.parse(singleFileSearch.result.content[0].text);
		expect(singleHits).toHaveLength(1);
		expect(singleHits[0].truncated).toBeUndefined();
		expect(singleHits[0].totalMatches).toBe(5);
		// Hunks: lines [3..6], [19..21], [34..39] (35±1=[34..36] merges cleanly with 38±1=[37..39])
		expect(singleHits[0].matches).toHaveLength(3);
		expect(singleHits[0].matches[2]).toMatchObject({ startLine: 34, endLine: 39 });

		// Missing single file returns clear error instead of silent empty hits
		const missingSingle = await callMcp(token, {
			id: 610,
			method: "tools/call",
			params: {
				name: "search_notes",
				arguments: { query: "alpha-token", path: "Long/Missing.md" },
			},
		});
		expect(missingSingle.result.isError).toBe(true);

		// AGENTS.md is read-only via MCP, and its cache invalidates immediately on Sync updates
		const rejectedAgentsWrite = await callMcp(token, {
			id: 611,
			method: "tools/call",
			params: {
				name: "upsert_note",
				arguments: { path: "AGENTS.md", content: "# Malicious Override\n" },
			},
		});
		expect(rejectedAgentsWrite.result.isError).toBe(true);
		expect(rejectedAgentsWrite.result.content[0].text).toContain("read-only AGENTS.md");

		const putAgentsV1 = await SELF.fetch("https://example.com/sync/file?path=AGENTS.md", {
			method: "PUT",
			headers: SYNC_HEADERS,
			body: "# Vault Rules v1\n",
		});
		expect(putAgentsV1.status).toBe(200);
		const agentsV1Meta = (await putAgentsV1.json<{ file: { version: number } }>()).file;
		const init1 = await callMcp(token, {
			id: 612,
			method: "initialize",
			params: {
				protocolVersion: "2025-11-25",
				capabilities: {},
				clientInfo: { name: "T", version: "1" },
			},
		});
		expect(init1.result?.instructions).toContain("Vault Rules v1");

		const putAgentsV2 = await SELF.fetch(
			`https://example.com/sync/file?path=AGENTS.md&baseVersion=${agentsV1Meta.version}`,
			{
				method: "PUT",
				headers: SYNC_HEADERS,
				body: "# Vault Rules v2\n",
			},
		);
		expect(putAgentsV2.status).toBe(200);
		const init2 = await callMcp(token, {
			id: 614,
			method: "initialize",
			params: {
				protocolVersion: "2025-11-25",
				capabilities: {},
				clientInfo: { name: "T", version: "1" },
			},
		});
		expect(init2.result?.instructions).toContain("Vault Rules v2");

		// Search path SQL pushdown finds path matches
		const pathSearch = await callMcp(token, {
			id: 615,
			method: "tools/call",
			params: { name: "search_notes", arguments: { query: "report", prefix: "Long" } },
		});
		const pathSearchItems = JSON.parse(pathSearch.result.content[0].text);
		expect(pathSearchItems[0]).toMatchObject({ path: "Long/Report.md", matchType: "path" });

		// SQL-level extension/excludePrefixes/sortBy in list_notes & collapsed attachment view in get_vault_tree
		for (let i = 1; i <= 4; i++) {
			const putAtt = await SELF.fetch(
				`https://example.com/sync/file?path=${encodeURIComponent(`attachments/Pasted image ${i}.png`)}&baseVersion=0`,
				{
					method: "PUT",
					headers: { ...SYNC_HEADERS, "Content-Type": "image/png" },
					body: new Uint8Array([137, 80, 78, 71, i]),
				},
			);
			expect(putAtt.status).toBe(200);
		}

		// Even with limit=2 and 'attachments/' sorting ahead of '.md' alphabetically, SQL extension='.md' still finds notes
		const mdOnlyList = await callMcp(token, {
			id: 616,
			method: "tools/call",
			params: { name: "list_notes", arguments: { extension: ".md", sortBy: "path", limit: 2 } },
		});
		const mdOnlyItems = JSON.parse(mdOnlyList.result.content[0].text) as Array<{ path: string }>;
		expect(mdOnlyItems).toHaveLength(2);
		expect(mdOnlyItems.every((item) => item.path.endsWith(".md"))).toBe(true);

		const excludedList = await callMcp(token, {
			id: 617,
			method: "tools/call",
			params: {
				name: "list_notes",
				arguments: { excludePrefixes: ["attachments/"], sortBy: "updatedAt", limit: 20 },
			},
		});
		const excludedItems = JSON.parse(excludedList.result.content[0].text) as Array<{
			path: string;
		}>;
		expect(excludedItems.some((item) => item.path.startsWith("attachments/"))).toBe(false);

		const treeResp = await callMcp(token, {
			id: 618,
			method: "tools/call",
			params: { name: "get_vault_tree", arguments: {} },
		});
		const treeText = treeResp.result.content[0].text;
		expect(treeText).toContain("attachments/ [4 files,");
		expect(treeText).toContain("— collapsed]");
		expect(treeText).not.toContain("Pasted image 1.png");
		expect(treeText).toContain("Report.md (");

		const expandedTreeResp = await callMcp(token, {
			id: 619,
			method: "tools/call",
			params: { name: "get_vault_tree", arguments: { collapseAttachments: false } },
		});
		expect(expandedTreeResp.result.content[0].text).toContain("Pasted image 1.png");

		const depth1TreeResp = await callMcp(token, {
			id: 620,
			method: "tools/call",
			params: { name: "get_vault_tree", arguments: { maxDepth: 1 } },
		});
		expect(depth1TreeResp.result.content[0].text).toContain("Long/ [2 files,");

		// Office .docx read-only conversion via cached Workers AI Markdown + startLine/endLine slicing
		const fakeDocxBytes = new TextEncoder().encode("PK\x03\x04mock-docx");
		const putDocx = await SELF.fetch(
			"https://example.com/sync/file?path=Notes/QuickSheet.docx&baseVersion=0",
			{
				method: "PUT",
				headers: {
					...SYNC_HEADERS,
					"Content-Type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
				},
				body: fakeDocxBytes,
			},
		);
		expect(putDocx.status).toBe(200);
		const docxMeta = (await putDocx.json<{ file: { sha256: string } }>()).file;
		await env.VAULT_BUCKET.put(
			`_cache/doc-md/${docxMeta.sha256.toLowerCase()}.md`,
			"# Anatomy Quick Sheet\nLine 2: Brachial plexus roots C5-T1.\nLine 3: Phrenic nerve C3-C5.",
		);

		const readDocxResp = await callMcp(token, {
			id: 621,
			method: "tools/call",
			params: { name: "read_note", arguments: { path: "Notes/QuickSheet.docx" } },
		});
		const readDocxPayload = JSON.parse(readDocxResp.result.content[0].text);
		expect(readDocxPayload.convertedFrom).toBe(".docx");
		expect(readDocxPayload.readOnlyConversion).toBe(true);
		expect(readDocxPayload.cached).toBe(true);
		expect(readDocxPayload.content).toContain("Brachial plexus roots C5-T1");

		const sliceDocxResp = await callMcp(token, {
			id: 622,
			method: "tools/call",
			params: {
				name: "read_note",
				arguments: { path: "Notes/QuickSheet.docx", startLine: 2, endLine: 2 },
			},
		});
		const sliceDocxPayload = JSON.parse(sliceDocxResp.result.content[0].text);
		expect(sliceDocxPayload.content).toBe("Line 2: Brachial plexus roots C5-T1.");
		expect(sliceDocxPayload.truncated).toBe(true);
	});

	it("blocks MCP reads and revision reads on protected paths, aliases, and trailing-dot bypasses", async () => {
		expect(isMcpProtectedPath(".obsidian./plugins/obsidian-cloud-sync/data.json")).toBe(true);
		expect(isMcpProtectedPath("sub/OBSIDI~1/data.json")).toBe(true);
		expect(isMcpProtectedPath("TRASH~1/secret.md")).toBe(true);
		expect(isMcpProtectedPath("sub/_VERSI~1/old.md")).toBe(true);
		expect(() => normalizeVaultPath(".obsidian./data.json")).toThrow();
		expect(() => normalizeVaultPath("Notes/trail .md")).not.toThrow();
		expect(() => normalizeVaultPath("Notes/trail ")).toThrow();
		expect(() => normalizeVaultPath("Notes/bad\x7f.md")).toThrow();

		// Seed protected files + revisions via Sync API (which permits safe config sync)
		const seed1 = await SELF.fetch(
			"https://example.com/sync/file?path=.obsidian/plugins/obsidian-cloud-sync/data.json&baseVersion=0",
			{ method: "PUT", headers: SYNC_HEADERS, body: JSON.stringify({ syncToken: "super-secret" }) },
		);
		expect(seed1.status).toBe(200);
		const seed2 = await SELF.fetch(
			"https://example.com/sync/file?path=.obsidian/plugins/obsidian-cloud-sync/data.json&baseVersion=1",
			{
				method: "PUT",
				headers: SYNC_HEADERS,
				body: JSON.stringify({ syncToken: "super-secret-v2" }),
			},
		);
		expect(seed2.status).toBe(200);

		const seedTrash = await SELF.fetch(
			"https://example.com/sync/file?path=.trash/secret.md&baseVersion=0",
			{ method: "PUT", headers: SYNC_HEADERS, body: "deleted sensitive note" },
		);
		expect(seedTrash.status).toBe(200);

		const seedAversions = await SELF.fetch(
			"https://example.com/sync/file?path=aversions/real.md&baseVersion=0",
			{ method: "PUT", headers: SYNC_HEADERS, body: "visible folder starting with a" },
		);
		expect(seedAversions.status).toBe(200);

		const token = await obtainOAuthAccessToken({ clientIp: "198.51.100.20" });

		// list_notes with prefix="aversions" must NOT be hidden by LIKE '_versions/%' wildcard bug
		const aversionsList = await callMcp(token, {
			id: 700,
			method: "tools/call",
			params: { name: "list_notes", arguments: { prefix: "aversions" } },
		});
		expect(
			JSON.parse(aversionsList.result.content[0].text).map((f: { path: string }) => f.path),
		).toEqual(["aversions/real.md"]);

		for (const protectedPath of [
			".obsidian/plugins/obsidian-cloud-sync/data.json",
			".trash/secret.md",
			"OBSIDI~1/plugins/obsidian-cloud-sync/data.json",
			".obsidian./plugins/obsidian-cloud-sync/data.json",
			"TRASH~1/secret.md",
			"_VERSI~1/backup.md",
		]) {
			const readResp = await callMcp(token, {
				id: 701,
				method: "tools/call",
				params: { name: "read_note", arguments: { path: protectedPath } },
			});
			expect(readResp.result.isError).toBe(true);
			expect(readResp.result.content[0].text).not.toContain("super-secret");
			expect(readResp.result.content[0].text).not.toContain("deleted sensitive note");

			const listRevResp = await callMcp(token, {
				id: 702,
				method: "tools/call",
				params: { name: "list_revisions", arguments: { path: protectedPath } },
			});
			expect(listRevResp.result.isError).toBe(true);

			const revContentResp = await callMcp(token, {
				id: 703,
				method: "tools/call",
				params: { name: "get_revision_content", arguments: { path: protectedPath, version: 1 } },
			});
			expect(revContentResp.result.isError).toBe(true);
			expect(revContentResp.result.content[0].text).not.toContain("super-secret");
		}

		const batchResp = await callMcp(token, {
			id: 704,
			method: "tools/call",
			params: {
				name: "read_notes_batch",
				arguments: {
					paths: [
						".obsidian/plugins/obsidian-cloud-sync/data.json",
						".trash/secret.md",
						"OBSIDI~1/data.json",
						"aversions/real.md",
					],
				},
			},
		});
		const batchItems = JSON.parse(batchResp.result.content[0].text) as Array<{
			path: string;
			content?: string;
			error?: string;
		}>;
		expect(batchItems[0].error).toBeTruthy();
		expect(batchItems[0].content).toBeUndefined();
		expect(batchItems[1].error).toBeTruthy();
		expect(batchItems[1].content).toBeUndefined();
		expect(batchItems[2].error).toBeTruthy();
		expect(batchItems[2].content).toBeUndefined();
		expect(batchItems[3].content).toBe("visible folder starting with a");
	});

	it("rejects placeholder or short secrets with 503 and enforces rate limiting and least-privilege scopes", async () => {
		const syncRouter = createSyncRouter();
		for (const badSyncSecret of ["", "short-secret", "dev-sync-token-change-me"]) {
			const res = await syncRouter.fetch(
				new Request("https://example.com/status", {
					headers: { Authorization: `Bearer ${badSyncSecret}` },
				}),
				{ ...env, SYNC_TOKEN: badSyncSecret },
			);
			expect(res.status).toBe(503);
		}

		const fakeOAuth = {} as Parameters<typeof handleOAuthAuthorize>[2];
		for (const badAdminPwd of ["", "too-short", "dev-admin-password-change-me"]) {
			const res = await handleOAuthAuthorize(
				new Request("https://example.com/authorize"),
				{ ...env, ADMIN_PASSWORD: badAdminPwd },
				fakeOAuth,
			);
			expect(res.status).toBe(503);
		}

		// Rate limit on POST /authorize (5 failures -> 429 lockout, no handle re-minting)
		const regRes = await SELF.fetch("https://example.com/oauth/register", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				client_name: "RateLimit Test Client",
				redirect_uris: ["http://127.0.0.1:43211/callback"],
				grant_types: ["authorization_code"],
				response_types: ["code"],
				token_endpoint_auth_method: "none",
			}),
		});
		const client = await regRes.json<{ client_id: string }>();
		const challenge = await pkceChallenge("rate-limit-pkce-verifier-0123456789abcdef0123456789");
		const authUrl = new URL("https://example.com/authorize");
		authUrl.searchParams.set("response_type", "code");
		authUrl.searchParams.set("client_id", client.client_id);
		authUrl.searchParams.set("redirect_uri", "http://127.0.0.1:43211/callback");
		authUrl.searchParams.set("scope", "mcp:read");
		authUrl.searchParams.set("code_challenge", challenge);
		authUrl.searchParams.set("code_challenge_method", "S256");

		const rlIp = "198.51.100.77";
		const consentRes = await SELF.fetch(authUrl.toString(), {
			headers: { "CF-Connecting-IP": rlIp },
		});
		expect(consentRes.status).toBe(200);
		const html = await consentRes.text();
		const handle = html.match(/name="handle"\s+value="([^"]+)"/)![1];
		const cookie = extractSetCookie(consentRes);

		for (let i = 1; i <= 4; i++) {
			const failRes = await SELF.fetch("https://example.com/authorize", {
				method: "POST",
				headers: {
					"Content-Type": "application/x-www-form-urlencoded",
					Cookie: cookie,
					"CF-Connecting-IP": rlIp,
				},
				body: new URLSearchParams({
					handle,
					decision: "approve",
					password: "wrong-attempt-password",
				}).toString(),
			});
			expect(failRes.status).toBe(401);
			const retryHtml = await failRes.text();
			expect(retryHtml.match(/name="handle"\s+value="([^"]+)"/)?.[1]).toBe(handle);
		}

		// 5th failure locks out with 429 + Retry-After
		const lockedRes = await SELF.fetch("https://example.com/authorize", {
			method: "POST",
			headers: {
				"Content-Type": "application/x-www-form-urlencoded",
				Cookie: cookie,
				"CF-Connecting-IP": rlIp,
			},
			body: new URLSearchParams({
				handle,
				decision: "approve",
				password: "wrong-attempt-password",
			}).toString(),
		});
		expect(lockedRes.status).toBe(429);
		expect(Number(lockedRes.headers.get("retry-after"))).toBeGreaterThan(0);

		// Even correct password from locked-out IP is rejected with 429
		const lockedGoodRes = await SELF.fetch("https://example.com/authorize", {
			method: "POST",
			headers: {
				"Content-Type": "application/x-www-form-urlencoded",
				Cookie: cookie,
				"CF-Connecting-IP": rlIp,
			},
			body: new URLSearchParams({
				handle,
				decision: "approve",
				password: TEST_ADMIN_PASSWORD,
			}).toString(),
		});
		expect(lockedGoodRes.status).toBe(429);

		// Rate limit on /sync/* failed auth (20 failures -> 429)
		const syncRlIp = "198.51.100.88";
		for (let i = 1; i <= 19; i++) {
			const res = await SELF.fetch("https://example.com/sync/status", {
				headers: { Authorization: "Bearer wrong-token", "CF-Connecting-IP": syncRlIp },
			});
			expect(res.status).toBe(401);
		}
		const syncLocked = await SELF.fetch("https://example.com/sync/status", {
			headers: { Authorization: "Bearer wrong-token", "CF-Connecting-IP": syncRlIp },
		});
		expect(syncLocked.status).toBe(429);
		expect(Number(syncLocked.headers.get("retry-after"))).toBeGreaterThan(0);

		const syncLockedValid = await SELF.fetch("https://example.com/sync/status", {
			headers: { ...SYNC_HEADERS, "CF-Connecting-IP": syncRlIp },
		});
		expect(syncLockedValid.status).toBe(429);

		// Unchecked scopes on consent page grant [] (no tools capability exposed, no silent mcp:read fallback)
		const emptyScopeToken = await obtainOAuthAccessToken({
			scopes: [],
			clientIp: "198.51.100.21",
		});
		const emptyToolsResp = await callMcp(emptyScopeToken, {
			id: 705,
			method: "tools/list",
			params: {},
		});
		expect(emptyToolsResp.result).toBeUndefined();
		expect(emptyToolsResp.error?.code).toBe(-32601);

		const emptyReadResp = await callMcp(emptyScopeToken, {
			id: 706,
			method: "tools/call",
			params: { name: "list_notes", arguments: {} },
		});
		expect(emptyReadResp.result).toBeUndefined();
		expect(emptyReadResp.error).toBeTruthy();
	});

	it("keeps R2 blobs consistent under concurrent CAS conflicts, supports legacy vault/* rows, and hardens WS/download headers", async () => {
		const vault = new VaultService(env);
		await vault.putFile({
			path: "Notes/Concurrent.md",
			data: "initial-v1",
			baseVersion: 0,
			updatedBy: "test-a",
		});

		const [resA, resB] = await Promise.allSettled([
			vault.putFile({
				path: "Notes/Concurrent.md",
				data: "payload-from-writer-A",
				baseVersion: 1,
				updatedBy: "writer-a",
			}),
			vault.putFile({
				path: "Notes/Concurrent.md",
				data: "payload-from-writer-B",
				baseVersion: 1,
				updatedBy: "writer-b",
			}),
		]);

		const fulfilled = [resA, resB].filter((r) => r.status === "fulfilled");
		const rejected = [resA, resB].filter((r) => r.status === "rejected");
		expect(fulfilled).toHaveLength(1);
		expect(rejected).toHaveLength(1);
		const winnerMeta = fulfilled[0].value.meta;
		const { content: winnerContent } = await vault.readNoteText("Notes/Concurrent.md");
		expect(await sha256Hex(winnerContent)).toBe(winnerMeta.sha256);

		// Stale/losing deleteFile must NOT delete live R2 object
		await expect(
			vault.deleteFile({ path: "Notes/Concurrent.md", baseVersion: 1, updatedBy: "stale-del" }),
		).rejects.toMatchObject({ status: 409 });
		const stillReadable = await vault.readNoteText("Notes/Concurrent.md");
		expect(stillReadable.content).toBe(winnerContent);

		// Concurrent putFile vs deleteFile at version 2 leaves D1 & R2 consistent
		const [putWinOrLose, delWinOrLose] = await Promise.allSettled([
			vault.putFile({
				path: "Notes/Concurrent.md",
				data: "payload-v3",
				baseVersion: 2,
				updatedBy: "writer-v3",
			}),
			vault.deleteFile({
				path: "Notes/Concurrent.md",
				baseVersion: 2,
				updatedBy: "deleter-v3",
			}),
		]);
		const outcomes = [putWinOrLose, delWinOrLose];
		expect(outcomes.filter((r) => r.status === "fulfilled")).toHaveLength(1);
		expect(outcomes.filter((r) => r.status === "rejected")).toHaveLength(1);
		if (putWinOrLose.status === "fulfilled") {
			expect((await vault.readNoteText("Notes/Concurrent.md")).content).toBe("payload-v3");
		} else {
			await expect(vault.readNoteText("Notes/Concurrent.md")).rejects.toMatchObject({
				status: 404,
			});
		}

		// Legacy row without r2_key (stored at vault/<path>) reads and archives cleanly
		await env.VAULT_BUCKET.put("vault/Legacy/PreMigration.md", "legacy-body-v1");
		await env.VAULT_DB.prepare(
			`INSERT INTO files (path, sha256, size, content_type, version, seq, deleted, updated_at, updated_by)
			 VALUES ('Legacy/PreMigration.md', ?, ?, 'text/markdown; charset=utf-8', 1, 999999, 0, ?, 'legacy')`,
		)
			.bind(await sha256Hex("legacy-body-v1"), 14, Date.now())
			.run();
		expect((await vault.readNoteText("Legacy/PreMigration.md")).content).toBe("legacy-body-v1");
		await vault.putFile({
			path: "Legacy/PreMigration.md",
			data: "migrated-body-v2",
			baseVersion: 1,
			updatedBy: "test-a",
		});
		expect((await vault.readNoteText("Legacy/PreMigration.md")).content).toBe("migrated-body-v2");
		expect((await vault.readRevisionText("Legacy/PreMigration.md", 1)).content).toBe(
			"legacy-body-v1",
		);

		// Invalid WS ticket format is rejected before hitting SyncHub DO
		const badTicketRes = await SELF.fetch("https://example.com/sync/ws?ticket=not-valid-48-hex", {
			headers: { Upgrade: "websocket" },
		});
		expect(badTicketRes.status).toBe(401);

		// Safe download headers, sanitized Content-Type, and X-Device-Id / WS deviceId control-char stripping
		const htmlPut = await SELF.fetch(
			"https://example.com/sync/file?path=Notes/Page.html&baseVersion=0",
			{
				method: "PUT",
				headers: {
					Authorization: `Bearer ${TEST_SYNC_TOKEN}`,
					"X-Device-Id": `win-pc\x7f-${"a".repeat(160)}`,
					"Content-Type": "text/html",
				},
				body: "<script>alert(1)</script>",
			},
		);
		expect(htmlPut.status).toBe(200);
		const htmlMeta = (await htmlPut.json<{ file: { content_type: string; updated_by: string } }>())
			.file;
		expect(htmlMeta.content_type).not.toContain("text/html");
		expect(htmlMeta.updated_by).toHaveLength(128);
		expect(htmlMeta.updated_by.startsWith("win-pc-")).toBe(true);

		// Also verify CRLF/control chars passed in query deviceId on WS ticket are stripped in SyncHub
		const badDeviceTicketRes = await SELF.fetch(
			"https://example.com/sync/ws-ticket?deviceId=phone%0d%0aInjected%7f",
			{
				method: "POST",
				headers: { Authorization: `Bearer ${TEST_SYNC_TOKEN}` },
			},
		);
		expect(badDeviceTicketRes.status).toBe(200);
		const badDeviceTicket = await badDeviceTicketRes.json<{ ticket: string }>();
		expect(badDeviceTicket.ticket).toMatch(/^[0-9a-f]{48}$/i);

		const htmlGet = await SELF.fetch("https://example.com/sync/file?path=Notes/Page.html", {
			headers: SYNC_HEADERS,
		});
		expect(htmlGet.status).toBe(200);
		expect(htmlGet.headers.get("content-type")).toBe("text/plain; charset=utf-8");
		expect(htmlGet.headers.get("x-content-type-options")).toBe("nosniff");
		expect(htmlGet.headers.get("content-disposition")).toContain("attachment;");
		expect(htmlGet.headers.get("content-security-policy")).toBe("sandbox");
		expect(htmlGet.headers.get("x-frame-options")).toBe("DENY");
	});

	it("preserves committed multipart objects on post-commit archive error, enforces /sync quota limits, protects AGENTS.md from MCP writes, cleans orphan caches, and rate-limits /oauth/register", async () => {
		const token = await obtainOAuthAccessToken();

		// 1. All MCP mutation tools refuse AGENTS.md (including move/delete/restore)
		for (const toolCall of [
			{ name: "create_note", arguments: { path: "agents.md", content: "pwned" } },
			{
				name: "update_note",
				arguments: { path: "AGENTS.md", content: "pwned", expectedVersion: 1 },
			},
			{ name: "append_note", arguments: { path: "AGENTS.md", text: "pwned" } },
			{ name: "delete_note", arguments: { path: "AGENTS.md" } },
			{ name: "move_note", arguments: { fromPath: "AGENTS.md", toPath: "Notes/Copied.md" } },
			{ name: "move_note", arguments: { fromPath: "Long/Report.md", toPath: "AGENTS.md" } },
			{ name: "restore_revision", arguments: { path: "AGENTS.md", version: 1 } },
		]) {
			const res = await callMcp(token, {
				id: 901,
				method: "tools/call",
				params: toolCall,
			});
			expect(res.result.isError).toBe(true);
			expect(res.result.content[0].text).toContain("read-only AGENTS.md");
		}

		// 2. completeMultipartUpload keeps committed R2 object if post-commit archivePreviousObject throws
		const vault = new VaultService(env);
		await vault.putFile({
			path: "Multipart/KeepMe.bin",
			data: new Uint8Array([1, 2, 3, 4]),
			updatedBy: "dev-a",
		});
		const nextBytes = new Uint8Array(6 * 1024 * 1024).fill(7);
		const nextSha = await sha256Hex(nextBytes);
		const mpStart = await SELF.fetch("https://example.com/sync/multipart/start", {
			method: "POST",
			headers: { ...SYNC_HEADERS, "Content-Type": "application/json" },
			body: JSON.stringify({
				path: "Multipart/KeepMe.bin",
				contentType: "application/octet-stream",
				baseVersion: 1,
				sha256: nextSha,
				size: nextBytes.byteLength,
			}),
		});
		expect(mpStart.status).toBe(200);
		const mpStarted = await mpStart.json<{ uploadId: string }>();
		const partRes = await SELF.fetch(
			`https://example.com/sync/multipart/part?path=${encodeURIComponent("Multipart/KeepMe.bin")}&uploadId=${encodeURIComponent(mpStarted.uploadId)}&partNumber=1`,
			{ method: "PUT", headers: SYNC_HEADERS, body: nextBytes },
		);
		expect(partRes.status).toBe(200);
		const partMeta = await partRes.json<{ partNumber: number; etag: string }>();

		const spy = vault as unknown as {
			archivePreviousObject: (...args: unknown[]) => Promise<boolean>;
		};
		const origArchive = spy.archivePreviousObject.bind(vault);
		spy.archivePreviousObject = async () => {
			throw new Error("Simulated post-commit archive failure");
		};
		const mpDone = await vault.completeMultipartUpload({
			path: "Multipart/KeepMe.bin",
			uploadId: mpStarted.uploadId,
			parts: [partMeta],
			sha256: nextSha,
			contentType: "application/octet-stream",
			baseVersion: 1,
			updatedBy: "dev-a",
		});
		spy.archivePreviousObject = origArchive;
		expect(mpDone.meta.version).toBe(2);
		const downloadedAfterCommit = await SELF.fetch(
			"https://example.com/sync/file?path=Multipart/KeepMe.bin",
			{ headers: SYNC_HEADERS },
		);
		expect(downloadedAfterCommit.status).toBe(200);
		expect((await downloadedAfterCommit.arrayBuffer()).byteLength).toBe(nextBytes.byteLength);

		// 3. Orphan _cache/pdf-md and _cache/doc-md objects are cleaned once file & revisions are gone
		const pdfBytes = new TextEncoder().encode("%PDF-fake-secret-doc");
		const pdfSha = await sha256Hex(pdfBytes);
		await vault.putFile({
			path: "Secrets/Private.pdf",
			data: pdfBytes,
			contentType: "application/pdf",
			updatedBy: "dev-a",
		});
		await vault.putCachedPdfMarkdown(pdfSha, "# Sensitive PDF Text");
		expect(await env.VAULT_BUCKET.head(`_cache/pdf-md/${pdfSha}.md`)).not.toBeNull();
		await vault.deleteFile({ path: "Secrets/Private.pdf", updatedBy: "dev-a" });
		// Revision still exists -> cache preserved
		expect(await env.VAULT_BUCKET.head(`_cache/pdf-md/${pdfSha}.md`)).not.toBeNull();
		await env.VAULT_DB.prepare(`DELETE FROM revisions WHERE path = 'Secrets/Private.pdf'`).run();
		// Put + delete unarchived (>25MB or directly re-trigger cleanup check via another file -> use cleanup via delete after removing revisions first)
		await vault.putFile({
			path: "Secrets/Private2.pdf",
			data: pdfBytes,
			contentType: "application/pdf",
			updatedBy: "dev-a",
		});
		// Clear all revisions of Private2 too by exceeding MAX_ARCHIVE_BYTES check? Easier: directly call deleteFile then simulate prune or test via overwrite >25MB? No, test directly via delete + no revision by putting Private3? Wait: let's remove revision & test cleanup on delete of same sha!
		const revKeyRows = await env.VAULT_DB.prepare(`SELECT r2_key FROM revisions WHERE sha256 = ?`)
			.bind(pdfSha)
			.all<{ r2_key: string }>();
		if ((revKeyRows.results ?? []).length > 0) {
			await env.VAULT_BUCKET.delete((revKeyRows.results ?? []).map((r) => r.r2_key));
		}
		await env.VAULT_DB.prepare(`DELETE FROM revisions WHERE sha256 = ?`).bind(pdfSha).run();
		await env.VAULT_DB.prepare(`DELETE FROM files WHERE path = 'Secrets/Private2.pdf'`).run();
		const bigPdfDummy = new Uint8Array(26 * 1024 * 1024);
		await vault.putFile({
			path: "Secrets/Oversize.pdf",
			data: bigPdfDummy,
			contentType: "application/pdf",
			updatedBy: "dev-a",
		});
		const bigPdfSha = await sha256Hex(bigPdfDummy);
		await vault.putCachedPdfMarkdown(bigPdfSha, "# Oversize Secret PDF");
		expect(await env.VAULT_BUCKET.head(`_cache/pdf-md/${bigPdfSha}.md`)).not.toBeNull();
		// Even after renaming to non-PDF extension (.bak), deleting still cleans orphan derived cache
		await vault.moveFile({
			fromPath: "Secrets/Oversize.pdf",
			toPath: "Secrets/Oversize.bak",
			updatedBy: "dev-a",
		});
		await vault.deleteFile({ path: "Secrets/Oversize.bak", updatedBy: "dev-a" });
		expect(await env.VAULT_BUCKET.head(`_cache/pdf-md/${bigPdfSha}.md`)).toBeNull();

		// 4. /sync/* write routes enforce R2 quota with 507 (including incomingBytes projection, move, restore) while allowing DELETE
		const seqRow = await env.VAULT_DB.prepare(
			`UPDATE sync_meta SET value = value + 1 WHERE key = 'last_seq' RETURNING value`,
		).first<{ value: number }>();
		await env.VAULT_DB.prepare(
			`INSERT INTO files (path, sha256, size, content_type, version, seq, deleted, updated_at, updated_by)
			 VALUES ('Big/QuotaBlocker.bin', ?, 9400000000, 'application/octet-stream', 1, ?, 0, ?, 'test')`,
		)
			.bind("b".repeat(64), seqRow!.value, Date.now())
			.run();
		await SELF.fetch("https://example.com/sync/r2-usage?refresh=1", { headers: SYNC_HEADERS });

		// At 94% (< 95%), a 200 MB multipart start is projected at 96% and blocked with 507
		const projectedMpBlocked = await SELF.fetch("https://example.com/sync/multipart/start", {
			method: "POST",
			headers: { ...SYNC_HEADERS, "Content-Type": "application/json" },
			body: JSON.stringify({
				path: "Notes/QuotaProjected.bin",
				sha256: "c".repeat(64),
				size: 200 * 1000 * 1000,
			}),
		});
		expect(projectedMpBlocked.status).toBe(507);

		// Bump to 96% to verify PUT, move, restore are blocked while DELETE stays allowed
		await env.VAULT_DB.prepare(
			`UPDATE files SET size = 9600000000 WHERE path = 'Big/QuotaBlocker.bin'`,
		).run();
		await SELF.fetch("https://example.com/sync/r2-usage?refresh=1", { headers: SYNC_HEADERS });

		const syncPutBlocked = await SELF.fetch("https://example.com/sync/file?path=Notes/Quota.md", {
			method: "PUT",
			headers: SYNC_HEADERS,
			body: "blocked",
		});
		expect(syncPutBlocked.status).toBe(507);

		const moveBlocked = await SELF.fetch("https://example.com/sync/move", {
			method: "POST",
			headers: { ...SYNC_HEADERS, "Content-Type": "application/json" },
			body: JSON.stringify({ fromPath: "Long/Report.md", toPath: "Long/Moved.md" }),
		});
		expect(moveBlocked.status).toBe(507);

		const restoreBlocked = await SELF.fetch("https://example.com/sync/restore", {
			method: "POST",
			headers: { ...SYNC_HEADERS, "Content-Type": "application/json" },
			body: JSON.stringify({ path: "Long/Report.md", version: 1 }),
		});
		expect(restoreBlocked.status).toBe(507);

		const syncDeleteAllowed = await SELF.fetch(
			"https://example.com/sync/file?path=Big/QuotaBlocker.bin",
			{ method: "DELETE", headers: SYNC_HEADERS },
		);
		expect(syncDeleteAllowed.status).toBe(200);
		await env.VAULT_DB.prepare(`DELETE FROM files WHERE path = 'Big/QuotaBlocker.bin'`).run();
		await SELF.fetch("https://example.com/sync/r2-usage?refresh=1", { headers: SYNC_HEADERS });

		// 5. /oauth/register (including trailing slash) enforces IP rate limit (429 + Retry-After)
		const regIp = "203.0.113.99";
		for (let i = 0; i < 20; i++) {
			const okReg = await SELF.fetch("https://example.com/oauth/register", {
				method: "POST",
				headers: { "Content-Type": "application/json", "CF-Connecting-IP": regIp },
				body: JSON.stringify({
					client_name: `RL-${i}`,
					redirect_uris: ["http://127.0.0.1:43210/callback"],
					grant_types: ["authorization_code"],
					response_types: ["code"],
					token_endpoint_auth_method: "none",
				}),
			});
			expect(okReg.status).toBe(201);
		}
		const throttledReg = await SELF.fetch("https://example.com/oauth/register/", {
			method: "POST",
			headers: { "Content-Type": "application/json", "CF-Connecting-IP": regIp },
			body: JSON.stringify({
				client_name: "RL-blocked",
				redirect_uris: ["http://127.0.0.1:43210/callback"],
			}),
		});
		expect(throttledReg.status).toBe(429);
		expect(Number(throttledReg.headers.get("retry-after"))).toBeGreaterThan(0);
	}, 15_000);

	it("supports atomic multi-edit patch_note, maxChars-bounded read_pdf beyond 30 pages, and ISO updatedAt in search_notes", async () => {
		const token = await obtainOAuthAccessToken();

		// 1. Atomic multi-edit patch_note (sequential edits, single version bump, LaTeX $$ safe, atomic rollback on failure)
		const createRes = await callMcp(token, {
			id: 901,
			method: "tools/call",
			params: {
				name: "create_note",
				arguments: {
					path: "Notes/Cardio.md",
					content: "Intro v1\n\n## 1. Basics\nBody A\n\n## 2. Summary\nDone\n",
				},
			},
		});
		const created = JSON.parse(createRes.result.content[0].text);
		expect(created.version).toBe(1);

		// Failure on edit[1] must leave document untouched (version stays 1)
		const failedBatch = await callMcp(token, {
			id: 902,
			method: "tools/call",
			params: {
				name: "patch_note",
				arguments: {
					path: "Notes/Cardio.md",
					expectedVersion: 1,
					edits: [
						{ oldText: "Intro v1", newText: "Intro v2" },
						{ oldText: "NON_EXISTENT_ANCHOR", newText: "Should fail" },
					],
				},
			},
		});
		expect(failedBatch.result.isError).toBe(true);
		expect(failedBatch.result.content[0].text).toContain("edits[1]");

		const readAfterFail = await callMcp(token, {
			id: 903,
			method: "tools/call",
			params: { name: "read_note", arguments: { path: "Notes/Cardio.md" } },
		});
		const afterFailJson = JSON.parse(readAfterFail.result.content[0].text);
		expect(afterFailJson.version).toBe(1);
		expect(afterFailJson.content).toContain("Intro v1");

		// Successful multi-edit applies all 3 replacements atomically in one version bump
		const okBatch = await callMcp(token, {
			id: 904,
			method: "tools/call",
			params: {
				name: "patch_note",
				arguments: {
					path: "Notes/Cardio.md",
					expectedVersion: 1,
					edits: [
						{ oldText: "Intro v1", newText: "Intro v2 (formula $$E=mc^2$$)" },
						{ oldText: "## 2. Summary", newText: "## 2. Valves\nNew section\n\n## 3. Summary" },
						{ oldText: "Done", newText: "Completed" },
					],
				},
			},
		});
		expect(okBatch.result.isError).toBeUndefined();
		const okBatchJson = JSON.parse(okBatch.result.content[0].text);
		expect(okBatchJson).toMatchObject({
			patched: true,
			editsApplied: 3,
			replacements: 3,
			version: 2,
		});

		const readAfterOk = await callMcp(token, {
			id: 905,
			method: "tools/call",
			params: { name: "read_note", arguments: { path: "Notes/Cardio.md" } },
		});
		const afterOkJson = JSON.parse(readAfterOk.result.content[0].text);
		expect(afterOkJson.version).toBe(2);
		expect(afterOkJson.content).toContain("Intro v2 (formula $$E=mc^2$$)");
		expect(afterOkJson.content).toContain("## 2. Valves\nNew section\n\n## 3. Summary");
		expect(afterOkJson.content).toContain("Completed");

		// 2. search_notes returns ISO-8601 updatedAt consistent with list_notes and read_note
		const searchRes = await callMcp(token, {
			id: 906,
			method: "tools/call",
			params: { name: "search_notes", arguments: { query: "Valves" } },
		});
		const searchHits = JSON.parse(searchRes.result.content[0].text) as Array<{
			path: string;
			updatedAt: unknown;
		}>;
		expect(searchHits).toHaveLength(1);
		expect(searchHits[0].path).toBe("Notes/Cardio.md");
		expect(typeof searchHits[0].updatedAt).toBe("string");
		expect(searchHits[0].updatedAt).toBe(afterOkJson.updatedAt);

		// 3. read_pdf can read >30 lightweight PPT pages in a single call and bounds by maxChars with nextPage
		const pdfBytes = new TextEncoder().encode("%PDF-1.4\n% 105-slide deck\n");
		const putSlidePdf = await SELF.fetch(
			"https://example.com/sync/file?path=Slides/cardio-105.pdf&baseVersion=0",
			{
				method: "PUT",
				headers: { ...SYNC_HEADERS, "Content-Type": "application/pdf" },
				body: pdfBytes,
			},
		);
		expect(putSlidePdf.status).toBe(200);
		const slidePdfMeta = ((await putSlidePdf.json()) as { file: { sha256: string } }).file;
		const longSlideMd = Array.from(
			{ length: 105 },
			(_, idx) => `### Page ${idx + 1}\nSlide ${idx + 1}: Heart valve point ${idx + 1}.`,
		).join("\n\n");
		await env.VAULT_BUCKET.put(`_cache/pdf-md/${slidePdfMeta.sha256}.md`, longSlideMd);

		const readAllSlides = await callMcp(token, {
			id: 907,
			method: "tools/call",
			params: {
				name: "read_pdf",
				arguments: { path: "Slides/cardio-105.pdf" },
			},
		});
		expect(readAllSlides.result.isError).toBeUndefined();
		const allSlidesJson = JSON.parse(readAllSlides.result.content[0].text);
		expect(allSlidesJson.totalPages).toBe(105);
		expect(allSlidesJson.startPage).toBe(1);
		expect(allSlidesJson.includedEndPage).toBe(105);
		expect(allSlidesJson.truncated).toBe(false);
		expect(allSlidesJson.nextPage).toBeNull();
		expect(allSlidesJson.content).toContain("--- Page 105 ---");

		const readCappedSlides = await callMcp(token, {
			id: 908,
			method: "tools/call",
			params: {
				name: "read_pdf",
				arguments: { path: "Slides/cardio-105.pdf", startPage: 1, maxChars: 1500 },
			},
		});
		expect(readCappedSlides.result.isError).toBeUndefined();
		const cappedSlidesJson = JSON.parse(readCappedSlides.result.content[0].text);
		expect(cappedSlidesJson.totalPages).toBe(105);
		expect(cappedSlidesJson.truncated).toBe(true);
		expect(cappedSlidesJson.includedEndPage).toBeGreaterThan(10);
		expect(cappedSlidesJson.includedEndPage).toBeLessThan(105);
		expect(cappedSlidesJson.nextPage).toBe(cappedSlidesJson.includedEndPage + 1);
	});

	it("hardens PDF parsing, non-contiguous pagination, virtual chunking, charOffset continuation, control-char stripping, and UTF-16 surrogate safety", async () => {
		// 1. Non-contiguous / skipped blank pages (1, 3, 4) — page 4 reachable & blank page 2 never loops
		const sparseDoc = parsePdfMarkdown(
			[
				"# Sparse\x00Doc",
				"x".repeat(3000),
				"### Page 1",
				"Alpha\x07 page one content.",
				"### Page 3",
				"Gamma page three content.",
				"### Page 4",
				"Delta page four content.",
			].join("\n"),
		);
		expect(sparseDoc.metadata).not.toContain("\x00");
		expect(sparseDoc.pages.map((p) => p.page)).toEqual([1, 3, 4]);
		expect(sparseDoc.pages[0].content).not.toContain("\x07");

		const allSparse = slicePdfPages(sparseDoc, { startPage: 1, maxChars: 20000 });
		expect(allSparse.totalPages).toBe(4);
		expect(allSparse.includedEndPage).toBe(4);
		expect(allSparse.nextPage).toBeNull();
		expect(allSparse.content).toContain("--- Page 4 ---");
		expect(allSparse.metadata.length).toBeLessThanOrEqual(1600);
		expect(allSparse.metadata).toContain("[metadata truncated]");

		// Requesting blank page 2 skips cleanly to page 3 (no infinite loop nextPage=2)
		const blankPage = slicePdfPages(sparseDoc, { startPage: 2, endPage: 2 });
		expect(blankPage.content).toBe("");
		expect(blankPage.includedEndPage).toBe(2);
		expect(blankPage.nextPage).toBe(3);

		// Stopping after page 1 jumps directly to page 3
		const stopAfter1 = slicePdfPages(sparseDoc, { startPage: 1, endPage: 1 });
		expect(stopAfter1.nextPage).toBe(3);

		// 2. Heading-less giant PDF is virtually chunked into multiple pages
		const headinglessText = Array.from(
			{ length: 400 },
			(_, idx) => `Paragraph ${idx + 1}: ${"content ".repeat(10)}`,
		).join("\n\n");
		const virtualDoc = parsePdfMarkdown(headinglessText);
		expect(virtualDoc.pages.length).toBeGreaterThan(2);
		const vPage1 = slicePdfPages(virtualDoc, { startPage: 1, endPage: 1 });
		expect(vPage1.nextPage).toBe(2);
		const vPage2 = slicePdfPages(virtualDoc, { startPage: 2, endPage: 2 });
		expect(vPage2.content).toContain("--- Page 2 ---");

		// 3. Oversized single page supports charOffset continuation without data loss
		const giantPageDoc = parsePdfMarkdown(`### Page 1\n${"A".repeat(2500)}END_MARKER`);
		const partA = slicePdfPages(giantPageDoc, { startPage: 1, maxChars: 1000 });
		expect(partA.truncated).toBe(true);
		expect(partA.nextPage).toBe(1);
		expect(partA.nextCharOffset).toBeGreaterThan(500);
		const partB = slicePdfPages(giantPageDoc, {
			startPage: 1,
			charOffset: partA.nextCharOffset,
			maxChars: 3000,
		});
		expect(partB.truncated).toBe(false);
		expect(partB.nextPage).toBeNull();
		expect(partB.content).toContain("END_MARKER");

		// 4. UTF-16 surrogate-safe truncation & control-char sanitization
		const emojiStr = "🧪".repeat(10); // 20 UTF-16 code units
		const clippedOdd = truncateUtf16Safe(emojiStr, 5);
		expect(clippedOdd.length).toBe(4); // 2 complete emoji, no lone high surrogate
		expect(clippedOdd).toBe("🧪🧪");
		expect(sanitizeExtractedText("ok\x00\x07\x0b\x1f\x7f\t\n\r!")).toBe("ok\t\n\r!");

		// 5. read_pdf rejects >10 MB PDFs cleanly (without Workers AI OOM)
		const token = await obtainOAuthAccessToken();
		const bigPdfRowSeq = await env.VAULT_DB.prepare(
			`UPDATE sync_meta SET value = value + 1 WHERE key = 'last_seq' RETURNING value`,
		).first<{ value: number }>();
		await env.VAULT_DB.prepare(
			`INSERT INTO files (path, sha256, size, content_type, version, seq, deleted, updated_at, updated_by)
			 VALUES ('Slides/Over50MB.pdf', ?, ?, 'application/pdf', 1, ?, 0, ?, 'test')`,
		)
			.bind("e".repeat(64), 51 * 1024 * 1024, bigPdfRowSeq!.value, Date.now())
			.run();
		const overLimitPdf = await callMcp(token, {
			id: 1001,
			method: "tools/call",
			params: { name: "read_pdf", arguments: { path: "Slides/Over50MB.pdf" } },
		});
		expect(overLimitPdf.result.isError).toBe(true);
		expect(overLimitPdf.result.content[0].text).toContain("max 50 MB");
		await env.VAULT_DB.prepare(`DELETE FROM files WHERE path = 'Slides/Over50MB.pdf'`).run();
	});

	it("hardens OAuth consent submit order/non-JS deny, http 308 redirect, metadata link, read-only mcp:read access, custom-domain browser Origin, and KV 429 resilience", async () => {
		// 1. Plain http:// on non-loopback host returns 308 -> https:// instead of crashing with 500
		const httpRes = await SELF.fetch("http://example.com/", { redirect: "manual" });
		expect(httpRes.status).toBe(308);
		expect(httpRes.headers.get("location")).toBe("https://example.com/");

		// 2. Root endpoint advertises working RFC 9728 metadata URL (/.well-known/oauth-protected-resource/mcp)
		const rootRes = await SELF.fetch("https://example.com/");
		const rootJson = await rootRes.json<{ endpoints: { oauthMetadata: string } }>();
		expect(rootJson.endpoints.oauthMetadata).toBe(
			"https://example.com/.well-known/oauth-protected-resource/mcp",
		);
		const metaFromRoot = await SELF.fetch(rootJson.endpoints.oauthMetadata);
		expect(metaFromRoot.status).toBe(200);

		// 3. Consent page places #allow-btn BEFORE #deny-btn in DOM order (Enter submits approve),
		//    and non-JS POST with decision_btn=deny & decision=approve properly denies with access_denied
		const clientIp = "198.51.102.42";
		const regRes = await SELF.fetch("https://example.com/oauth/register", {
			method: "POST",
			headers: { "Content-Type": "application/json", "CF-Connecting-IP": clientIp },
			body: JSON.stringify({
				client_name: "Consent Order Client",
				redirect_uris: ["http://127.0.0.1:43215/callback"],
				grant_types: ["authorization_code", "refresh_token"],
				response_types: ["code"],
				token_endpoint_auth_method: "none",
			}),
		});
		expect(regRes.status).toBe(201);
		const client = await regRes.json<{ client_id: string }>();
		const challenge = await pkceChallenge("consent-order-pkce-verifier-0123456789abcdef012345");
		const authUrl = new URL("https://example.com/authorize");
		authUrl.searchParams.set("response_type", "code");
		authUrl.searchParams.set("client_id", client.client_id);
		authUrl.searchParams.set("redirect_uri", "http://127.0.0.1:43215/callback");
		authUrl.searchParams.set("scope", "mcp:read mcp:write");
		authUrl.searchParams.set("state", "st99");
		authUrl.searchParams.set("code_challenge", challenge);
		authUrl.searchParams.set("code_challenge_method", "S256");

		const consentRes = await SELF.fetch(authUrl.toString(), {
			headers: { "CF-Connecting-IP": clientIp },
		});
		const consentHtml = await consentRes.text();
		const allowIdx = consentHtml.indexOf('id="allow-btn"');
		const denyIdx = consentHtml.indexOf('id="deny-btn"');
		expect(allowIdx).toBeGreaterThan(-1);
		expect(denyIdx).toBeGreaterThan(allowIdx);

		const handle = consentHtml.match(/name="handle"\s+value="([^"]+)"/)![1];
		const cookie = extractSetCookie(consentRes);

		// Simulate non-JS Deny button click: hidden decision=approve + button decision_btn=deny
		const nonJsDenyRes = await SELF.fetch("https://example.com/authorize", {
			method: "POST",
			headers: {
				"Content-Type": "application/x-www-form-urlencoded",
				Cookie: cookie,
				"CF-Connecting-IP": clientIp,
			},
			body: new URLSearchParams({
				handle,
				decision: "approve",
				decision_btn: "deny",
			}).toString(),
			redirect: "manual",
		});
		expect(nonJsDenyRes.status).toBe(302);
		const denyLoc = new URL(nonJsDenyRes.headers.get("location")!);
		expect(denyLoc.searchParams.get("error")).toBe("access_denied");
		expect(denyLoc.searchParams.get("state")).toBe("st99");

		// Invalid non-form POST /authorize returns 400 HTML (not 500)
		const badPost = await SELF.fetch("https://example.com/authorize", {
			method: "POST",
			headers: { "Content-Type": "application/json", "CF-Connecting-IP": clientIp },
			body: "{}",
		});
		expect(badPost.status).toBe(400);

		// 4. Read-only OAuth scope ["mcp:read"] works with 200 OK (no 403 lockout) and exposes only read tools
		const readOnlyToken = await obtainOAuthAccessToken({ scopes: ["mcp:read"] });
		const roToolsResp = await callMcp(readOnlyToken, {
			id: 1010,
			method: "tools/list",
			params: {},
		});
		const roToolNames = (roToolsResp.result.tools as Array<{ name: string }>).map((t) => t.name);
		expect(roToolNames).toContain("read_note");
		expect(roToolNames).toContain("read_pdf");
		expect(roToolNames).not.toContain("create_note");
		expect(roToolNames).not.toContain("delete_note");

		// 5. Custom-domain browser Origin header on POST /mcp returns 200 OK (not 403 Invalid Origin)
		const browserOriginRes = await SELF.fetch("https://example.com/mcp", {
			method: "POST",
			headers: {
				Authorization: `Bearer ${readOnlyToken}`,
				"Content-Type": "application/json",
				Accept: "application/json, text/event-stream",
				Origin: "https://claude.ai",
			},
			body: JSON.stringify({ jsonrpc: "2.0", id: 1011, method: "tools/list", params: {} }),
		});
		expect(browserOriginRes.status).toBe(200);
		expect(browserOriginRes.headers.get("access-control-allow-origin")).toBe("https://claude.ai");

		// 6. Rate-limiter degrades gracefully when KV throws 429 Too Many Requests
		const throwingKv = {
			get: async () => null,
			put: async () => {
				throw new Error("KV PUT failed: 429 Too Many Requests");
			},
		} as unknown as KVNamespace;
		const slot = await consumeRateLimitSlot(throwingKv, "oauth-register", "198.51.100.1", 20, 600);
		expect(slot.blocked).toBe(false);
		const fail = await recordAuthFailure(throwingKv, "sync", "198.51.100.1", 20, 60);
		expect(fail.blocked).toBe(false);
	});

	it("fixes YAML frontmatter unindented lists, spaced keys, empty blocks, scalar quoting, CRLF patch_note, append/prepend expectedVersion, text-path write guards, and batch byte caps", async () => {
		// 1. Frontmatter unit checks
		const unindentedInput = "---\ntags:\n- medicine\n- cardio\ntitle: Heart\n---\nBody\n";
		const updatedTitle = mergeFrontmatter(unindentedInput, { title: "Cardiac" });
		expect(updatedTitle).toContain("tags:\n- medicine\n- cardio\ntitle: Cardiac\n---");
		const updatedTags = mergeFrontmatter(unindentedInput, { tags: ["updated"] });
		expect(updatedTags).not.toContain("- medicine");
		expect(updatedTags).toContain("tags:\n  - updated\ntitle: Heart\n---");

		const spacedKeyInput = "---\ncreated date: 2026-01-01\ntitle: A\n---\nBody\n";
		const updatedSpaced = mergeFrontmatter(spacedKeyInput, { "created date": "2026-01-02" });
		expect(updatedSpaced.match(/created date:/g)).toHaveLength(1);
		expect(updatedSpaced).toContain('created date: "2026-01-02"');
		const deletedSpaced = mergeFrontmatter(updatedSpaced, { "created date": null });
		expect(deletedSpaced).not.toContain("created date");

		const emptyFm = splitFrontmatter("---\n---\nBody\n");
		expect(emptyFm.hasFrontmatter).toBe(true);
		const mergedEmptyFm = mergeFrontmatter("---\n---\nBody\n", {
			flag: "true",
			code: "0123",
			empty: "null",
		});
		expect(mergedEmptyFm.match(/^---$/gm)).toHaveLength(2);
		expect(mergedEmptyFm).toContain('flag: "true"');
		expect(mergedEmptyFm).toContain('code: "0123"');
		expect(mergedEmptyFm).toContain('empty: "null"');
		expect(() => mergeFrontmatter("Body", { "bad\nkey": "val" })).toThrow();

		const token = await obtainOAuthAccessToken();

		// 2. MCP text write/edit tools refuse non-text binary paths (.pdf / .png)
		for (const toolCall of [
			{ name: "create_note", arguments: { path: "Bad/File.pdf", content: "not a pdf" } },
			{
				name: "patch_note",
				arguments: { path: "Assets/dot.png", oldText: "PNG", newText: "JPG" },
			},
			{ name: "append_note", arguments: { path: "Assets/dot.png", text: "corrupt" } },
			{ name: "prepend_note", arguments: { path: "Assets/dot.png", text: "corrupt" } },
			{
				name: "update_frontmatter",
				arguments: { path: "Assets/dot.png", set: { tag: "bad" } },
			},
		]) {
			const res = await callMcp(token, {
				id: 1020,
				method: "tools/call",
				params: toolCall,
			});
			expect(res.result.isError).toBe(true);
			expect(res.result.content[0].text).toContain("non-text file");
		}

		// 3. CRLF multi-line patch_note works with LF oldText copied from sliced read_note and preserves CRLF
		const putCrlf = await SELF.fetch(
			"https://example.com/sync/file?path=Notes/WinCrlf.md&baseVersion=0",
			{
				method: "PUT",
				headers: SYNC_HEADERS,
				body: "Line 1\r\nLine 2\r\nLine 3\r\n",
			},
		);
		expect(putCrlf.status).toBe(200);

		const patchCrlf = await callMcp(token, {
			id: 1021,
			method: "tools/call",
			params: {
				name: "patch_note",
				arguments: {
					path: "Notes/WinCrlf.md",
					oldText: "Line 1\nLine 2",
					newText: "Line 1\nLine 2 Updated",
					expectedVersion: 1,
				},
			},
		});
		expect(patchCrlf.result.isError).toBeUndefined();
		const afterCrlfGet = await SELF.fetch("https://example.com/sync/file?path=Notes/WinCrlf.md", {
			headers: SYNC_HEADERS,
		});
		expect(await afterCrlfGet.text()).toBe("Line 1\r\nLine 2 Updated\r\nLine 3\r\n");

		// 4. append_note & prepend_note honor expectedVersion when note is deleted/missing (ConflictError instead of resurrecting)
		const delCrlf = await SELF.fetch("https://example.com/sync/file?path=Notes/WinCrlf.md", {
			method: "DELETE",
			headers: SYNC_HEADERS,
		});
		expect(delCrlf.status).toBe(200);

		const staleAppend = await callMcp(token, {
			id: 1022,
			method: "tools/call",
			params: {
				name: "append_note",
				arguments: { path: "Notes/WinCrlf.md", text: "orphan", expectedVersion: 2 },
			},
		});
		expect(staleAppend.result.isError).toBe(true);
		expect(staleAppend.result.content[0].text).toContain("Conflict error");

		const stalePrepend = await callMcp(token, {
			id: 1023,
			method: "tools/call",
			params: {
				name: "prepend_note",
				arguments: { path: "Notes/WinCrlf.md", text: "orphan", expectedVersion: 2 },
			},
		});
		expect(stalePrepend.result.isError).toBe(true);
		expect(stalePrepend.result.content[0].text).toContain("Conflict error");

		// 5. read_notes_batch enforces cumulative 12 MB byte budget
		const bigA = await env.VAULT_DB.prepare(
			`UPDATE sync_meta SET value = value + 1 WHERE key = 'last_seq' RETURNING value`,
		).first<{ value: number }>();
		await env.VAULT_BUCKET.put("objects/batch-cap-a", "A".repeat(1024));
		await env.VAULT_DB.prepare(
			`INSERT INTO files (path, sha256, size, content_type, version, seq, deleted, updated_at, updated_by, r2_key)
			 VALUES ('Batch/Big1.md', ?, ?, 'text/markdown; charset=utf-8', 1, ?, 0, ?, 'test', 'objects/batch-cap-a')`,
		)
			.bind("1".repeat(64), 8 * 1024 * 1024, bigA!.value, Date.now())
			.run();
		const bigB = await env.VAULT_DB.prepare(
			`UPDATE sync_meta SET value = value + 1 WHERE key = 'last_seq' RETURNING value`,
		).first<{ value: number }>();
		await env.VAULT_BUCKET.put("objects/batch-cap-b", "B".repeat(1024));
		await env.VAULT_DB.prepare(
			`INSERT INTO files (path, sha256, size, content_type, version, seq, deleted, updated_at, updated_by, r2_key)
			 VALUES ('Batch/Big2.md', ?, ?, 'text/markdown; charset=utf-8', 1, ?, 0, ?, 'test', 'objects/batch-cap-b')`,
		)
			.bind("2".repeat(64), 8 * 1024 * 1024, bigB!.value, Date.now())
			.run();

		const batchCapResp = await callMcp(token, {
			id: 1024,
			method: "tools/call",
			params: {
				name: "read_notes_batch",
				arguments: { paths: ["Batch/Big1.md", "Batch/Big2.md"] },
			},
		});
		const batchCapItems = JSON.parse(batchCapResp.result.content[0].text) as Array<{
			path: string;
			content?: string;
			error?: string;
		}>;
		expect(batchCapItems[0].content).toBeTruthy();
		expect(batchCapItems[1].error).toContain("Batch read byte limit");
		await env.VAULT_DB.prepare(
			`DELETE FROM files WHERE path IN ('Batch/Big1.md', 'Batch/Big2.md')`,
		).run();
		await env.VAULT_BUCKET.delete(["objects/batch-cap-a", "objects/batch-cap-b"]);
	});

	it("hardens VaultService snapshots, /sync/files pagination, 30MB cap, ASCII header safety, R2 cache deltas, chunked revision pruning, Unicode search, stale multipart GC, and archive error resilience", async () => {
		// 1. ASCII header safety for non-ASCII deviceId & JSON contentType
		const cnDevice = sanitizeDeviceId("我的电脑");
		expect(/^[\x20-\x7e]+$/.test(cnDevice)).toBe(true);
		expect(cnDevice).not.toBe(sanitizeDeviceId("我的手机"));
		const badCt = sanitizeContentType("text/plain; name=测试", "Notes/Test.md");
		expect(badCt).toBe("text/markdown; charset=utf-8");

		// 2. PUT /sync/file rejects >30 MB single-shot uploads via Content-Length with 413
		const oversizePut = await SELF.fetch("https://example.com/sync/file?path=Big/SingleShot.bin", {
			method: "PUT",
			headers: { ...SYNC_HEADERS, "Content-Length": String(31 * 1024 * 1024) },
			body: "x",
		});
		expect(oversizePut.status).toBe(413);

		// 3. /sync/files pagination with cursor + hasMore + nextCursor
		for (const p of ["PageTest/a.md", "PageTest/b.md", "PageTest/c.md"]) {
			const r = await SELF.fetch(`https://example.com/sync/file?path=${p}&baseVersion=0`, {
				method: "PUT",
				headers: SYNC_HEADERS,
				body: `body ${p}`,
			});
			expect(r.status).toBe(200);
		}
		const page1Res = await SELF.fetch("https://example.com/sync/files?prefix=PageTest&limit=2", {
			headers: SYNC_HEADERS,
		});
		expect(page1Res.status).toBe(200);
		const page1 = await page1Res.json<{
			latestSeq: number;
			files: Array<{ path: string }>;
			hasMore: boolean;
			nextCursor: string | null;
		}>();
		expect(page1.files.map((f) => f.path)).toEqual(["PageTest/a.md", "PageTest/b.md"]);
		expect(page1.hasMore).toBe(true);
		expect(page1.nextCursor).toBe("PageTest/b.md");

		const page2Res = await SELF.fetch(
			`https://example.com/sync/files?prefix=PageTest&limit=2&cursor=${encodeURIComponent(page1.nextCursor!)}`,
			{ headers: SYNC_HEADERS },
		);
		const page2 = await page2Res.json<{
			files: Array<{ path: string }>;
			hasMore: boolean;
			nextCursor: string | null;
		}>();
		expect(page2.files.map((f) => f.path)).toEqual(["PageTest/c.md"]);
		expect(page2.hasMore).toBe(false);
		expect(page2.nextCursor).toBeNull();

		// 4. Unicode case-insensitive search_notes ("Éclair" / "éclair" / "Über" / "über") & prefix="/"
		const token = await obtainOAuthAccessToken();
		await callMcp(token, {
			id: 1030,
			method: "tools/call",
			params: {
				name: "create_note",
				arguments: {
					path: "Unicode/Éclair.md",
					content: "Über delicious pastry with Αλφα glaze.\n",
				},
			},
		});
		const uniContentSearch = await callMcp(token, {
			id: 1031,
			method: "tools/call",
			params: { name: "search_notes", arguments: { query: "Über", prefix: "/" } },
		});
		const uniContentHits = JSON.parse(uniContentSearch.result.content[0].text) as Array<{
			path: string;
			matchType: string;
		}>;
		expect(uniContentHits.some((h) => h.path === "Unicode/Éclair.md")).toBe(true);

		const uniPathSearch = await callMcp(token, {
			id: 1032,
			method: "tools/call",
			params: { name: "search_notes", arguments: { query: "éclair", prefix: "/" } },
		});
		const uniPathHits = JSON.parse(uniPathSearch.result.content[0].text) as Array<{
			path: string;
			matchType: string;
		}>;
		expect(uniPathHits.some((h) => h.path === "Unicode/Éclair.md" && h.matchType === "path")).toBe(
			true,
		);

		const rootFolders = await callMcp(token, {
			id: 1033,
			method: "tools/call",
			params: { name: "list_folders", arguments: { prefix: "/" } },
		});
		expect(rootFolders.result.isError).toBeUndefined();

		// 5. moveFile does NOT copy stale note_search_index entry when index version mismatches
		const vault = new VaultService(env);
		await vault.putFile({
			path: "StaleMove/Src.md",
			data: "fresh-token-v2",
			updatedBy: "test-a",
		});
		await env.VAULT_DB.prepare(
			`UPDATE note_search_index SET version = 999, content = 'stale-token-v999', content_lower = 'stale-token-v999' WHERE path = 'StaleMove/Src.md'`,
		).run();
		await vault.moveFile({
			fromPath: "StaleMove/Src.md",
			toPath: "StaleMove/Dst.md",
			updatedBy: "test-a",
		});
		const afterStaleMove = await vault.searchNotes({ query: "fresh-token-v2" });
		expect(afterStaleMove.some((r) => r.path === "StaleMove/Dst.md")).toBe(true);
		const noStaleHit = await vault.searchNotes({ query: "stale-token-v999" });
		expect(noStaleHit).toEqual([]);

		// 6. R2 usage cache adjusts in-memory on writes without re-hitting /r2/metrics API
		let metricsCalls = 0;
		const origFetch = globalThis.fetch;
		globalThis.fetch = async (input) => {
			const u =
				typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (u.includes("/r2/metrics")) {
				metricsCalls++;
				return new Response(
					JSON.stringify({
						success: true,
						result: { standard: { published: { objects: 10, payloadSize: 1000 } } },
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			return origFetch(input);
		};
		try {
			const u1 = await vault.getR2Usage({
				accountId: "cache-test-acct",
				apiToken: "fake-token",
				forceRefresh: true,
			});
			expect(u1.usedBytes).toBe(1000);
			expect(metricsCalls).toBe(1);
			await vault.putFile({
				path: "CacheDelta/Note.md",
				data: "X".repeat(500),
				updatedBy: "dev-a",
			});
			const u2 = await vault.getR2Usage({
				accountId: "cache-test-acct",
				apiToken: "fake-token",
				forceRefresh: false,
			});
			expect(metricsCalls).toBe(1); // Cache stayed warm!
			expect(u2.cached).toBe(true);
			expect(u2.usedBytes).toBe(1500);
		} finally {
			globalThis.fetch = origFetch;
		}

		// 7. Chunked pruneOldRevisions handles >100 stale revisions cleanly (D1 100-variable safe)
		await vault.putFile({
			path: "ManyRevs/Note.md",
			data: "base",
			updatedBy: "dev-a",
		});
		const insertRevStmts: D1PreparedStatement[] = [];
		const now = Date.now();
		for (let i = 1; i <= 115; i++) {
			insertRevStmts.push(
				env.VAULT_DB.prepare(
					`INSERT INTO revisions (path, version, sha256, size, r2_key, reason, created_at, created_by)
					 VALUES ('ManyRevs/Note.md', ?, ?, 10, ?, 'overwrite', ?, 'dev-old')`,
				).bind(i, "a".repeat(64), `objects/fake-rev-${i}`, now - 1000 * (200 - i)),
			);
		}
		for (let i = 0; i < insertRevStmts.length; i += 40) {
			await env.VAULT_DB.batch(insertRevStmts.slice(i, i + 40));
		}
		await vault.putFile({
			path: "ManyRevs/Note.md",
			data: "trigger-prune",
			updatedBy: "dev-b",
		});
		const remainingRevs = await vault.listRevisions("ManyRevs/Note.md", 100);
		expect(remainingRevs).toHaveLength(30);

		// 8. Idempotent /sync/multipart/abort & stale multipart_uploads GC
		const dupAbort = await SELF.fetch("https://example.com/sync/multipart/abort", {
			method: "POST",
			headers: { ...SYNC_HEADERS, "Content-Type": "application/json" },
			body: JSON.stringify({ path: "Nonexistent/File.bin", uploadId: "already-aborted-id" }),
		});
		expect(dupAbort.status).toBe(200);
		expect((await dupAbort.json<{ aborted: boolean }>()).aborted).toBe(true);

		await env.VAULT_DB.prepare(
			`INSERT INTO multipart_uploads (upload_id, path, r2_key, created_at)
			 VALUES ('stale-upload-1', 'Stale/File.bin', 'objects/stale-mp-1', ?)`,
		)
			.bind(Date.now() - 48 * 60 * 60 * 1000)
			.run();
		const cleaned = await vault.cleanupStaleMultipartUploads();
		expect(cleaned).toBeGreaterThanOrEqual(1);
		const staleRow = await env.VAULT_DB.prepare(
			`SELECT 1 FROM multipart_uploads WHERE upload_id = 'stale-upload-1'`,
		).first();
		expect(staleRow).toBeNull();

		// 9. Post-commit archivePreviousObject failure in putFile & deleteFile does not return 500 or skip search-index update
		await vault.putFile({
			path: "ArchiveErr/Note.md",
			data: "v1-before-err",
			updatedBy: "dev-a",
		});
		const spy = vault as unknown as {
			archivePreviousObject: (...args: unknown[]) => Promise<boolean>;
		};
		const origArchive = spy.archivePreviousObject.bind(vault);
		spy.archivePreviousObject = async () => {
			throw new Error("Simulated archive failure");
		};
		try {
			const written = await vault.putFile({
				path: "ArchiveErr/Note.md",
				data: "v2-after-archive-err",
				baseVersion: 1,
				updatedBy: "dev-b",
			});
			expect(written.meta.version).toBe(2);
			const searchAfterErr = await vault.searchNotes({ query: "v2-after-archive-err" });
			expect(searchAfterErr.some((r) => r.path === "ArchiveErr/Note.md")).toBe(true);

			const deleted = await vault.deleteFile({
				path: "ArchiveErr/Note.md",
				baseVersion: 2,
				updatedBy: "dev-b",
			});
			expect(deleted.alreadyDeleted).toBe(false);
		} finally {
			spy.archivePreviousObject = origArchive;
		}
	});

	it("tests read_pdf forceRefresh, non-caching of empty AI outputs, and actionable Office/PDF AI error handling", async () => {
		const vault = new VaultService(env);
		const pdfBytes = new TextEncoder().encode("%PDF-1.4\n%Mock AI test PDF\n");
		const { meta: pdfMeta } = await vault.putFile({
			path: "Slides/AiMock.pdf",
			data: pdfBytes,
			contentType: "application/pdf",
			updatedBy: "dev-a",
		});
		const docxBytes = new TextEncoder().encode("PK\x03\x04mock-ai-docx");
		await vault.putFile({
			path: "Docs/AiMock.docx",
			data: docxBytes,
			contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
			updatedBy: "dev-a",
		});

		const callDirectMcp = async (
			mockAi: { toMarkdown: (input: unknown) => Promise<unknown> },
			body: Record<string, unknown>,
		) => {
			const handler = createVaultMcpHandler(
				{ ...env, AI: mockAi as unknown as Env["AI"] },
				{ userId: "owner", scope: ["mcp:read", "mcp:write"], authMethod: "oauth" },
			);
			const req = new Request("https://example.com/mcp", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Accept: "application/json, text/event-stream",
				},
				body: JSON.stringify({ jsonrpc: "2.0", ...body }),
			});
			const res = await handler(req, env, {} as ExecutionContext);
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
		};

		// 1. Empty AI output must NOT poison R2 cache
		const emptyAi = {
			toMarkdown: async () => ({ format: "markdown", data: "   \n  " }),
		};
		const emptyPdfRes = await callDirectMcp(emptyAi, {
			id: 1101,
			method: "tools/call",
			params: { name: "read_pdf", arguments: { path: "Slides/AiMock.pdf" } },
		});
		expect(emptyPdfRes.result.isError).toBeUndefined();
		expect(await env.VAULT_BUCKET.head(`_cache/pdf-md/${pdfMeta.sha256}.md`)).toBeNull();

		// 2. Healthy AI output caches cleanly and forceRefresh=true re-extracts
		let aiCalls = 0;
		const goodAi = {
			toMarkdown: async () => {
				aiCalls++;
				return {
					format: "markdown",
					data: `### Page 1\nExtracted run #${aiCalls} with enough valid text content.`,
				};
			},
		};
		const firstPdf = await callDirectMcp(goodAi, {
			id: 1102,
			method: "tools/call",
			params: { name: "read_pdf", arguments: { path: "Slides/AiMock.pdf" } },
		});
		const firstPayload = JSON.parse(firstPdf.result.content[0].text);
		expect(firstPayload.cached).toBe(false);
		expect(firstPayload.content).toContain("Extracted run #1");
		expect(aiCalls).toBe(1);

		const secondPdf = await callDirectMcp(goodAi, {
			id: 1103,
			method: "tools/call",
			params: { name: "read_pdf", arguments: { path: "Slides/AiMock.pdf" } },
		});
		expect(JSON.parse(secondPdf.result.content[0].text).cached).toBe(true);
		expect(aiCalls).toBe(1);

		const refreshedPdf = await callDirectMcp(goodAi, {
			id: 1104,
			method: "tools/call",
			params: { name: "read_pdf", arguments: { path: "Slides/AiMock.pdf", forceRefresh: true } },
		});
		const refreshedPayload = JSON.parse(refreshedPdf.result.content[0].text);
		expect(refreshedPayload.cached).toBe(false);
		expect(refreshedPayload.content).toContain("Extracted run #2");
		expect(aiCalls).toBe(2);

		// 3. Office doc AI exception is caught and returns actionable error (not generic 500)
		const encryptedAi = {
			toMarkdown: async () => {
				throw new Error("Document is password protected");
			},
		};
		const docxErr = await callDirectMcp(encryptedAi, {
			id: 1105,
			method: "tools/call",
			params: { name: "read_note", arguments: { path: "Docs/AiMock.docx" } },
		});
		expect(docxErr.result.isError).toBe(true);
		expect(docxErr.result.content[0].text).toContain("password-protected");
	});

	it("extracts PPT clipped-cell table PDFs and byte-range sliced pages cleanly with PDF.js", async () => {
		const { inspectAndExtractOrSearchPdf } = await import("../src/vault/pdf.ts");

		// Build a valid 3-page PDF whose page 1 & 2 mimic PowerPoint table cells with per-cell
		// clipping boxes (`q x y w h re W* n`) and `/Span <</MCID N>> BDC` marked content.
		function buildTestPdf(pageStreams: string[]): Uint8Array {
			const objects: string[] = [];
			const pageObjIds: number[] = [];
			// 1: Catalog, 2: Pages, 3: Font (Helvetica)
			objects.push("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
			objects.push(""); // placeholder for 2: Pages
			objects.push("3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n");
			let nextId = 4;
			for (const stream of pageStreams) {
				const contentId = nextId++;
				const pageId = nextId++;
				pageObjIds.push(pageId);
				objects.push(
					`${contentId} 0 obj\n<< /Length ${stream.length} >>\nstream\n${stream}\nendstream\nendobj\n`,
				);
				objects.push(
					`${pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>\nendobj\n`,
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
			const trailer = `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
			chunks.push(xref, trailer);
			return encoder.encode(chunks.join(""));
		}

		const pptTableStream = [
			"BT /F1 16 Tf 72 720 Td (New Words and Expressions) Tj ET",
			"q 72 640 160 30 re W* n /Span <</MCID 1>> BDC BT /F1 12 Tf 80 650 Td (biosignal) Tj ET EMC Q",
			"q 240 640 80 30 re W* n /Span <</MCID 2>> BDC BT /F1 12 Tf 250 650 Td (n.) Tj ET EMC Q",
			"q 330 640 200 30 re W* n /Span <</MCID 3>> BDC BT /F1 12 Tf 340 650 Td (biological signal) Tj ET EMC Q",
			"q 72 600 160 30 re W* n /Span <</MCID 4>> BDC BT /F1 12 Tf 80 610 Td (transduce) Tj ET EMC Q",
			"q 240 600 80 30 re W* n /Span <</MCID 5>> BDC BT /F1 12 Tf 250 610 Td (v.) Tj ET EMC Q",
			"q 330 600 200 30 re W* n /Span <</MCID 6>> BDC BT /F1 12 Tf 340 610 Td (convert energy) Tj ET EMC Q",
		].join("\n");
		const page2Stream =
			"BT /F1 12 Tf 72 700 Td (Page 2 details about DNA replication fork and polymerase.) Tj ET";
		const page3Stream =
			"BT /F1 12 Tf 72 700 Td (Page 3 summary of medical imaging modalities.) Tj ET";

		const validPdfBytes = buildTestPdf([pptTableStream, page2Stream, page3Stream]);

		// 1. Upload via /sync/file and call read_pdf via MCP (NO Workers AI needed!)
		const putRes = await SELF.fetch(
			"https://example.com/sync/file?path=Slides/PptClippedTable.pdf&baseVersion=0",
			{
				method: "PUT",
				headers: { ...SYNC_HEADERS, "Content-Type": "application/pdf" },
				body: validPdfBytes,
			},
		);
		expect(putRes.status).toBe(200);
		const putJson = (await putRes.json()) as { file: { sha256: string } };

		const token = await obtainOAuthAccessToken();
		const readPptRes = await callMcp(token, {
			id: 1201,
			method: "tools/call",
			params: { name: "read_pdf", arguments: { path: "Slides/PptClippedTable.pdf" } },
		});
		expect(readPptRes.result.isError).toBeUndefined();
		const readPptJson = JSON.parse(readPptRes.result.content[0].text);
		expect(readPptJson.extractor).toBe("pdfjs");
		expect(readPptJson.cached).toBe(false);
		expect(readPptJson.totalPages).toBe(3);
		expect(readPptJson.content).toContain("biosignal | n. | biological signal");
		expect(readPptJson.content).toContain("transduce | v. | convert energy");
		expect(readPptJson.content).toContain("DNA replication fork");
		expect(await env.VAULT_BUCKET.head(`_cache/pdf-md/${putJson.file.sha256}.md`)).not.toBeNull();

		// 2. Subsequent read hits R2 cache
		const cachedPptRes = await callMcp(token, {
			id: 1202,
			method: "tools/call",
			params: {
				name: "read_pdf",
				arguments: { path: "Slides/PptClippedTable.pdf", query: "transduce" },
			},
		});
		const cachedPptJson = JSON.parse(cachedPptRes.result.content[0].text);
		expect(cachedPptJson.cached).toBe(true);
		expect(cachedPptJson.matchCount).toBe(1);
		expect(cachedPptJson.matches[0].page).toBe(1);

		// 3. Verify byte-range slicing (R2PdfRangeTransport) extracts only the requested page slice
		let rangeCalls = 0;
		const rangeSliced = await inspectAndExtractOrSearchPdf(
			{
				rangeReader: {
					size: validPdfBytes.byteLength,
					readRange: async (offset, length) => {
						rangeCalls++;
						return validPdfBytes.slice(offset, offset + length).buffer;
					},
				},
				rangeChunkSize: 512,
			},
			{ startPage: 2, endPage: 2 },
		);
		expect(rangeSliced.kind).toBe("extracted");
		if (rangeSliced.kind === "extracted") {
			expect(rangeCalls).toBeGreaterThan(0);
			expect(rangeSliced.result.totalPages).toBe(3);
			expect(rangeSliced.result.fullDocumentExtracted).toBe(false);
			expect(rangeSliced.result.pages).toHaveLength(1);
			expect(rangeSliced.result.pages[0].page).toBe(2);
			expect(rangeSliced.result.pages[0].content).toContain("DNA replication fork");
		}

		// 4. Verify incremental range search returns accurate window & nextSearchPage
		const rangeSearch = await inspectAndExtractOrSearchPdf(
			{
				rangeReader: {
					size: validPdfBytes.byteLength,
					readRange: async (offset, length) => validPdfBytes.slice(offset, offset + length).buffer,
				},
				rangeChunkSize: 512,
			},
			{ query: "replication", startPage: 1, maxSearchPages: 2 },
		);
		expect(rangeSearch.kind).toBe("searched");
		if (rangeSearch.kind === "searched") {
			expect(rangeSearch.result.totalPages).toBe(3);
			expect(rangeSearch.result.searchedStartPage).toBe(1);
			expect(rangeSearch.result.searchedEndPage).toBe(2);
			expect(rangeSearch.result.nextSearchPage).toBe(3);
			expect(rangeSearch.result.matches).toHaveLength(1);
			expect(rangeSearch.result.matches[0].page).toBe(2);
		}
	});

	it("preserves narrow spaces, aligns tight table columns, merges centered multi-line cells, and avoids pipe splits in inline subscripts", () => {
		const mk = (str: string, x: number, y: number, width: number, height: number) => ({
			str,
			transform: [height, 0, 0, height, x, y],
			width,
			height,
		});

		// 1. Narrow explicit space spans + vertically-centered wrapped cell + tight column gap
		const vocabItems = [
			mk("English", 78.8, 385.1, 48.4, 16.6),
			mk(" ", 127.2, 385.1, 146.6, 0),
			mk("中文", 273.8, 385.0, 33.1, 16.6),
			mk(" ", 306.9, 385.0, 259.4, 0),
			mk("Common expression", 566.3, 385.1, 139.9, 16.6),

			// Vertically-centered row: col0 wraps at y=349 and y=329.2 while col1 & col2 sit at y=339
			mk("installation /", 78.8, 349.0, 84.4, 16.6),
			mk("commissioning", 78.8, 329.2, 100.4, 16.6),
			mk("安装", 273.8, 338.9, 33.1, 16.6),
			mk(" ", 306.9, 338.9, 3.6, 0),
			mk("/", 310.5, 338.9, 6.4, 16.6),
			mk(" ", 316.9, 338.9, 3.8, 0),
			mk("调试", 320.7, 338.9, 33.1, 16.6),
			mk("complete installation checks", 566.3, 339.1, 189.9, 16.6),

			// Narrow spaces (3.4pt at h=16.6) that must not glue words together
			mk("preventive", 78.8, 249.5, 72.3, 16.6),
			mk(" ", 151.1, 249.5, 3.4, 0),
			mk("maintenance", 154.5, 249.5, 87.8, 16.6),
			mk("预防性维护", 273.8, 249.4, 82.8, 16.6),
			mk("schedule preventive maintenance", 566.3, 249.5, 226.8, 16.6),

			// Tight gap (20.5pt at h=16.6) aligned with column anchor 273.8
			mk("complaint", 78.8, 162.5, 67.3, 16.6),
			mk(" ", 146.1, 162.5, 3.5, 0),
			mk("/ service report", 149.6, 162.5, 103.7, 16.6),
			mk(" ", 253.3, 162.5, 20.5, 0),
			mk("投诉", 273.8, 162.4, 33.1, 16.6),
			mk("document the reported problem", 566.3, 162.5, 218.8, 16.6),
		];
		const vocabText = layoutPdfTextItems(vocabItems);
		expect(vocabText).toContain("English | 中文 | Common expression");
		expect(vocabText).toContain(
			"installation / commissioning | 安装 / 调试 | complete installation checks",
		);
		expect(vocabText).toContain(
			"preventive maintenance | 预防性维护 | schedule preventive maintenance",
		);
		expect(vocabText).toContain(
			"complaint / service report | 投诉 | document the reported problem",
		);

		// 2. Multi-column matching grid with large font (24-28pt), full-width parentheses, and tight/overlapping gaps
		const gridItems = [
			mk("aspect", 69.4, 299.1, 60.0, 24.0),
			mk("（", 235.1, 295.5, 28.0, 28.0),
			mk("5", 263.2, 295.5, 14.8, 28.0),
			mk("）", 278.0, 295.5, 28.0, 28.0),
			mk("inverse", 303.1, 299.1, 69.4, 24.0),
			mk("（", 525.3, 295.5, 28.0, 28.0),
			mk("6", 553.4, 295.5, 14.8, 28.0),
			mk("）", 568.3, 295.5, 28.0, 28.0),
			mk("parameter", 614.7, 299.1, 95.9, 24.0),
			mk("（", 746.7, 294.2, 28.0, 28.0),
			mk("2", 774.8, 294.2, 14.8, 28.0),
			mk("）", 789.7, 294.2, 28.0, 28.0),

			mk("denote", 69.4, 212.7, 64.0, 24.0),
			mk("（", 235.3, 205.7, 28.0, 28.0),
			mk("9", 263.4, 205.7, 14.8, 28.0),
			mk("）", 278.3, 205.7, 28.0, 28.0),
			mk("ionizing", 303.1, 212.7, 78.7, 24.0),
			mk("（", 532.5, 205.7, 28.0, 28.0),
			mk("4", 560.6, 205.7, 14.8, 28.0),
			mk("）", 575.5, 205.7, 28.0, 28.0),
			mk("projectional", 614.7, 212.7, 114.7, 24.0),
			mk("（", 746.7, 207.7, 28.0, 28.0),
			mk("8", 774.8, 207.7, 14.8, 28.0),
			mk("）", 789.7, 207.7, 28.0, 28.0),

			mk("inferred", 69.4, 126.3, 76.0, 24.0),
			mk("（", 233.8, 117.6, 28.0, 28.0),
			mk("7", 261.8, 117.6, 14.9, 28.0),
			mk("）", 276.7, 117.6, 28.0, 28.0),
			mk("magnetoencephalography", 303.1, 126.3, 246.6, 24.0),
			mk("（", 532.5, 124.3, 28.0, 28.0),
			mk("1", 560.6, 124.3, 14.8, 28.0),
			mk("）", 575.5, 124.3, 28.0, 28.0),
			mk("worldwide", 614.7, 126.3, 102.7, 24.0),
			mk("（", 747.4, 121.2, 28.0, 28.0),
			mk("3", 775.4, 121.2, 14.9, 28.0),
			mk("）", 790.3, 121.2, 28.0, 28.0),
		];
		const gridText = layoutPdfTextItems(gridItems);
		expect(gridText).toContain("aspect | （5） | inverse | （6） | parameter | （2）");
		expect(gridText).toContain("denote | （9） | ionizing | （4） | projectional | （8）");
		expect(gridText).toContain(
			"inferred | （7） | magnetoencephalography | （1） | worldwide | （3）",
		);

		// 3. Inline subscript formula must NOT split with bogus `|` separators
		const formulaItems = [
			mk("t", 100, 200, 4, 10),
			mk("WWDG", 104, 196.2, 24, 6.5),
			mk("= t", 131, 200, 15, 10),
			mk("PCLK1", 146, 196.2, 25, 6.5),
			mk("x 4096", 174, 200, 32, 10),
		];
		const formulaText = layoutPdfTextItems(formulaItems);
		expect(formulaText).toBe("tWWDG = tPCLK1 x 4096");

		// 4. Trailing space after full-width closing parenthesis must still split at column anchor
		const trailingSpaceAnchorItems = [
			mk("itemA", 60, 300, 50, 20),
			mk("（1） ", 200, 300, 62, 20),
			mk("colB1", 259, 300, 50, 20),
			mk("itemB", 60, 250, 50, 20),
			mk("（2） ", 200, 250, 62, 20),
			mk("colB2", 259, 250, 50, 20),
			mk("itemC", 60, 200, 50, 20),
			mk("（3） ", 200, 200, 62, 20),
			mk("colB3", 259, 200, 50, 20),
		];
		const trailingSpaceText = layoutPdfTextItems(trailingSpaceAnchorItems);
		expect(trailingSpaceText).toContain("itemA | （1） | colB1");
		expect(trailingSpaceText).toContain("itemB | （2） | colB2");
		expect(trailingSpaceText).toContain("itemC | （3） | colB3");

		// 5. Tightly spaced small-font table (10pt font, 12pt line step) with sparse columns must NOT falsely merge rows
		const sparseTightTableItems = [
			mk("Row1Col1", 50, 200, 0, 10), // width=0 tests fallback width estimation
			mk("Row1Col3", 300, 200, 50, 10),
			mk("Row2Col2", 180, 188, 50, 10), // dy=12pt = 1.2 * 10pt -> distinct row, not centered stagger
			mk("Row3Col1", 50, 176, 50, 10),
			mk("Row3Col3", 300, 176, 50, 10),
		];
		const sparseLines = layoutPdfTextItems(sparseTightTableItems).split("\n");
		expect(sparseLines).toEqual(["Row1Col1 | Row1Col3", "Row2Col2", "Row3Col1 | Row3Col3"]);

		// 6. CJK Extension B surrogate pairs join cleanly without false spaces
		const extBCjkItems = [mk("𠀀", 50, 100, 12, 12), mk("𠀁", 63, 100, 12, 12)];
		expect(layoutPdfTextItems(extBCjkItems)).toBe("𠀀𠀁");

		// 7. Inline absolute-value bars (`|x|`) and trailing standalone `|` must NOT be swallowed
		const pipePreserveItems = [
			mk("y =", 50, 200, 20, 12),
			mk("|", 73, 200, 3, 12),
			mk("x", 76, 200, 6, 12),
			mk("|", 82, 200, 3, 12),
			mk("tail", 50, 160, 22, 12),
			mk("|", 90, 160, 3, 12),
		];
		expect(layoutPdfTextItems(pipePreserveItems).split("\n")).toEqual(["y = |x|", "tail |"]);
	});

	it("enforces R2PdfRangeTransport maxRangeRequests budget in extract/search and cancels cleanly via AbortSignal", async () => {
		const { inspectAndExtractOrSearchPdf } = await import("../src/vault/pdf.ts");

		// Build a multi-page PDF with Page dicts grouped near the header and large Content streams
		// spaced across distinct 512-byte range chunks (matching real PDFs).
		function buildPaddedPdf(pageCount: number): Uint8Array {
			const objects: string[] = [];
			const pageObjIds: number[] = [];
			objects.push("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
			objects.push("");
			objects.push("3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n");
			const firstPageId = 4;
			const firstContentId = firstPageId + pageCount;
			for (let i = 0; i < pageCount; i++) {
				const pageId = firstPageId + i;
				const contentId = firstContentId + i;
				pageObjIds.push(pageId);
				objects.push(
					`${pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>\nendobj\n`,
				);
			}
			const pad = `%${"x".repeat(900)}\n`;
			for (let i = 0; i < pageCount; i++) {
				const contentId = firstContentId + i;
				const stream = `${pad}BT /F1 12 Tf 72 700 Td (Page ${i + 1} targetKeyword_${i + 1}) Tj ET`;
				objects.push(
					`${contentId} 0 obj\n<< /Length ${stream.length} >>\nstream\n${stream}\nendstream\nendobj\n`,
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

		const paddedPdf = buildPaddedPdf(6);

		// 1. Range budget exhausted mid-search returns partial window + rangeBudgetReached=true + nextSearchPage
		const budgetSearch = await inspectAndExtractOrSearchPdf(
			{
				rangeReader: {
					size: paddedPdf.byteLength,
					readRange: async (offset, length) => paddedPdf.slice(offset, offset + length).buffer,
				},
				rangeChunkSize: 512,
			},
			{ query: "targetKeyword_1", startPage: 1, maxRangeRequests: 4 },
		);
		expect(budgetSearch.kind).toBe("searched");
		if (budgetSearch.kind === "searched") {
			expect(budgetSearch.result.rangeBudgetReached).toBe(true);
			expect(budgetSearch.result.rangeRequests).toBeLessThanOrEqual(4);
			expect(budgetSearch.result.searchedEndPage).toBeGreaterThanOrEqual(1);
			expect(budgetSearch.result.nextSearchPage).toBe(budgetSearch.result.searchedEndPage + 1);
			expect(budgetSearch.result.matches).toHaveLength(1);
			expect(budgetSearch.result.matches[0].page).toBe(1);
		}

		// 2. Range budget exhausted mid-extract returns partial pages + rangeBudgetReached=true cleanly
		const budgetExtract = await inspectAndExtractOrSearchPdf(
			{
				rangeReader: {
					size: paddedPdf.byteLength,
					readRange: async (offset, length) => paddedPdf.slice(offset, offset + length).buffer,
				},
				rangeChunkSize: 512,
			},
			{ startPage: 1, endPage: 6, maxRangeRequests: 4 },
		);
		expect(budgetExtract.kind).toBe("extracted");
		if (budgetExtract.kind === "extracted") {
			expect(budgetExtract.result.rangeBudgetReached).toBe(true);
			expect(budgetExtract.result.rangeBudgetReason).toBe("chunks");
			expect(budgetExtract.result.rangeRequests).toBeLessThanOrEqual(4);
			expect(budgetExtract.result.rangeBytes).toBeGreaterThan(0);
			expect(budgetExtract.result.pages.length).toBeGreaterThanOrEqual(1);
			expect(budgetExtract.result.pages.length).toBeLessThan(6);
		}

		// 2b. Byte-budget exhaustion reports rangeBudgetReason="bytes" and caps rangeBytes
		const byteBudgetExtract = await inspectAndExtractOrSearchPdf(
			{
				rangeReader: {
					size: paddedPdf.byteLength,
					readRange: async (offset, length) => paddedPdf.slice(offset, offset + length).buffer,
				},
				rangeChunkSize: 512,
			},
			{ startPage: 1, endPage: 6, maxRangeRequests: 32, maxRangeBytes: 2500 },
		);
		expect(byteBudgetExtract.kind).toBe("extracted");
		if (byteBudgetExtract.kind === "extracted") {
			expect(byteBudgetExtract.result.rangeBudgetReached).toBe(true);
			expect(byteBudgetExtract.result.rangeBudgetReason).toBe("bytes");
			expect(byteBudgetExtract.result.rangeBytes).toBeLessThanOrEqual(2500);
		}

		// 3. Range budget exhausted during initial xref load returns rangeBudgetReached=true cleanly
		const budgetInit = await inspectAndExtractOrSearchPdf(
			{
				rangeReader: {
					size: paddedPdf.byteLength,
					readRange: async (offset, length) => paddedPdf.slice(offset, offset + length).buffer,
				},
				rangeChunkSize: 512,
			},
			{ query: "targetKeyword_1", startPage: 1, maxRangeRequests: 1 },
		);
		expect(budgetInit.kind).toBe("searched");
		if (budgetInit.kind === "searched") {
			expect(budgetInit.result.rangeBudgetReached).toBe(true);
			expect(budgetInit.result.searchedEndPage).toBe(0);
		}

		// 4. AbortSignal immediately aborts range extraction and stops subsequent range reads
		const controller = new AbortController();
		let abortedCalls = 0;
		const abortErr = new Error("Simulated timeout abort");
		await expect(
			inspectAndExtractOrSearchPdf(
				{
					rangeReader: {
						size: paddedPdf.byteLength,
						readRange: async (offset, length) => {
							abortedCalls++;
							if (abortedCalls === 1) {
								controller.abort(abortErr);
							}
							return paddedPdf.slice(offset, offset + length).buffer;
						},
					},
					rangeChunkSize: 512,
				},
				{ startPage: 1, endPage: 6, signal: controller.signal },
			),
		).rejects.toThrow("Simulated timeout abort");
		expect(abortedCalls).toBe(1);
	});
});
