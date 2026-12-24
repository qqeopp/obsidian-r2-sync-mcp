import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vite-plus/test";
import { isConfiguredSecretValid, normalizeSecret, sha256Hex } from "../src/auth/crypto.ts";
import { handleOAuthAuthorize } from "../src/auth/oauth.ts";
import { checkRateLimit, consumeRateLimitSlot, recordAuthFailure } from "../src/auth/rate-limit.ts";
import workerEntry from "../src/index.ts";
import { SYNC_HUB_NAME, SyncHub } from "../src/sync/hub.ts";
import { createSyncRouter } from "../src/sync/routes.ts";
import { mergeFrontmatter, prependAfterFrontmatter } from "../src/vault/frontmatter.ts";
import { VaultService } from "../src/vault/service.ts";
import {
	guessContentType,
	MAX_MULTIPART_PART_BYTES,
	sanitizeContentType,
	sanitizeDeviceId,
} from "../src/vault/types.ts";

const TEST_SYNC_TOKEN = "test-sync-token-0123456789abcdef";
const TEST_ADMIN_PASSWORD = "test-admin-password-0123456789ab";

const SYNC_HEADERS = {
	Authorization: `Bearer ${TEST_SYNC_TOKEN}`,
	"X-Device-Id": "hardening-desktop",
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

describe("Server Core Hardening", () => {
	it("blocks concurrent rate-limit bursts even when KV writes throw 429 and caches clean /sync IPs", async () => {
		let kvReads = 0;
		const throwingKv = {
			get: async () => {
				kvReads++;
				return null;
			},
			put: async () => {
				throw new Error("KV PUT failed: 429 Too Many Requests");
			},
		} as unknown as KVNamespace;

		// Concurrent burst of 8 auth failures (max 5) must still trigger lockout via synchronous in-memory mirror
		const burst = await Promise.all(
			Array.from({ length: 8 }, () =>
				recordAuthFailure(throwingKv, "authorize", "198.51.100.201", 5, 300),
			),
		);
		expect(burst.filter((r) => r.blocked).length).toBeGreaterThanOrEqual(4);
		const preCheck = await checkRateLimit(throwingKv, "authorize", "198.51.100.201", 5);
		expect(preCheck.blocked).toBe(true);
		expect(preCheck.retryAfterSeconds).toBeGreaterThan(0);

		// Concurrent burst on consumeRateLimitSlot (max 3) allows only 3 slots even with throwing KV
		const slots = await Promise.all(
			Array.from({ length: 6 }, () =>
				consumeRateLimitSlot(throwingKv, "oauth-register", "198.51.100.202", 3, 600),
			),
		);
		expect(slots.filter((s) => !s.blocked)).toHaveLength(3);
		expect(slots.filter((s) => s.blocked)).toHaveLength(3);

		// Clean-IP cache avoids redundant KV reads and immediately evicts on failure
		const cleanReadsBefore = kvReads;
		const clean1 = await checkRateLimit(throwingKv, "sync", "198.51.100.203", 20, {
			cleanCacheTtlMs: 10_000,
		});
		const clean2 = await checkRateLimit(throwingKv, "sync", "198.51.100.203", 20, {
			cleanCacheTtlMs: 10_000,
		});
		expect(clean1.blocked).toBe(false);
		expect(clean2.blocked).toBe(false);
		expect(kvReads - cleanReadsBefore).toBe(1);

		await recordAuthFailure(throwingKv, "sync", "198.51.100.203", 20, 60);
		const afterFail = await checkRateLimit(throwingKv, "sync", "198.51.100.203", 20, {
			cleanCacheTtlMs: 10_000,
		});
		expect(afterFail.remaining).toBe(19);

		// Separate KV instance gets isolated WeakMap state
		const secondKv = {
			get: async () => null,
			put: async () => {},
		} as unknown as KVNamespace;
		const isolated = await checkRateLimit(secondKv, "authorize", "198.51.100.201", 5);
		expect(isolated.blocked).toBe(false);
		expect(isolated.remaining).toBe(5);
	});

	it("hardens SyncHub DO tickets, socket caps, ping/pong, close-code clamping, and 426 rejection", async () => {
		const nonWsRes = await SELF.fetch("https://example.com/sync/ws", {
			headers: SYNC_HEADERS,
		});
		expect(nonWsRes.status).toBe(426);

		const hub = env.SYNC_HUB as unknown as DurableObjectNamespace<SyncHub>;
		const stub = hub.getByName(SYNC_HUB_NAME);

		// Issuing >10 tickets for one device evicts the oldest tickets while keeping the newest valid
		const issued: string[] = [];
		for (let i = 0; i < 12; i++) {
			const t = await stub.issueTicket("cap-device");
			issued.push(t.ticket);
		}
		const oldestConsumed = await stub.consumeTicket(issued[0]);
		expect(oldestConsumed.valid).toBe(false);
		const newestConsumed = await stub.consumeTicket(issued[issued.length - 1]);
		expect(newestConsumed.valid).toBe(true);
		expect(newestConsumed.deviceId).toBe("cap-device");
		// Single-use replay rejected
		expect((await stub.consumeTicket(issued[issued.length - 1])).valid).toBe(false);

		// WebSocket ping/pong, oversized payload ignore, and self-actor suppression vs cross-actor delivery
		const t1 = await stub.issueTicket("ws-dev-a");
		const wsResA = await SELF.fetch(
			`https://example.com/sync/ws?ticket=${encodeURIComponent(t1.ticket)}`,
			{ headers: { Upgrade: "websocket" } },
		);
		expect(wsResA.status).toBe(101);
		const wsA = wsResA.webSocket!;
		wsA.accept();

		const receivedA: string[] = [];
		wsA.addEventListener("message", (evt) => {
			if (typeof evt.data === "string") receivedA.push(evt.data);
		});

		// JSON ping receives JSON pong; oversized payload is safely ignored
		wsA.send(JSON.stringify({ type: "ping" }));
		wsA.send("x".repeat(512));
		await new Promise((r) => setTimeout(r, 60));
		expect(receivedA.some((m) => m.includes('"type":"pong"'))).toBe(true);

		// Self-actor broadcast is suppressed; different actor is delivered
		const sentSelf = await stub.broadcast({
			type: "sync",
			seq: 9001,
			path: "Self.md",
			action: "put",
			actor: "ws-dev-a",
			timestamp: Date.now(),
		});
		const sentOther = await stub.broadcast({
			type: "sync",
			seq: 9002,
			path: "Other.md",
			action: "put",
			actor: "mcp:owner",
			timestamp: Date.now(),
		});
		await new Promise((r) => setTimeout(r, 60));
		expect(sentSelf).toBe(0);
		expect(sentOther).toBeGreaterThanOrEqual(1);
		expect(receivedA.some((m) => m.includes("Self.md"))).toBe(false);
		expect(receivedA.some((m) => m.includes("Other.md"))).toBe(true);

		wsA.close(1000, "done");
		await new Promise((r) => setTimeout(r, 40));

		// Unit-verify webSocketClose clamps RFC 6455 reserved/pseudo codes & >123B UTF-8 reasons,
		// webSocketError closes with 1011, and webSocketMessage catches ws.send throws cleanly
		const closeCalls: Array<{ code?: number; reason?: string }> = [];
		const mockWs = {
			close(code?: number, reason?: string) {
				closeCalls.push({ code, reason });
			},
			send() {
				throw new Error("socket closed");
			},
		} as unknown as WebSocket;

		for (const badCode of [1005, 1006, 1015, 1004, 2000, 999]) {
			SyncHub.prototype.webSocketClose(mockWs, badCode, "bad", false);
		}
		expect(closeCalls.every((c) => c.code === 1000 && c.reason === "")).toBe(true);

		closeCalls.length = 0;
		SyncHub.prototype.webSocketClose(mockWs, 3001, "断开".repeat(30), true);
		expect(closeCalls).toHaveLength(1);
		expect(closeCalls[0].code).toBe(3001);
		expect(new TextEncoder().encode(closeCalls[0].reason!).byteLength).toBeLessThanOrEqual(123);

		closeCalls.length = 0;
		SyncHub.prototype.webSocketError(mockWs);
		expect(closeCalls).toEqual([{ code: 1011, reason: "WebSocket error" }]);

		closeCalls.length = 0;
		SyncHub.prototype.webSocketMessage(mockWs, "ping");
		expect(closeCalls).toEqual([{ code: 1011, reason: "Send failed" }]);

		// Opening >5 concurrent sockets for the same device caps active sockets for that device
		const devSockets: WebSocket[] = [];
		for (let i = 0; i < 6; i++) {
			const tk = await stub.issueTicket("zombie-device");
			const res = await SELF.fetch(
				`https://example.com/sync/ws?ticket=${encodeURIComponent(tk.ticket)}`,
				{ headers: { Upgrade: "websocket" } },
			);
			expect(res.status).toBe(101);
			const sock = res.webSocket!;
			sock.accept();
			devSockets.push(sock);
		}
		await new Promise((r) => setTimeout(r, 50));
		const countAfterCap = await stub.getConnectedCount();
		expect(countAfterCap).toBeLessThanOrEqual(5);
		for (const s of devSockets) {
			try {
				s.close(1000, "cleanup");
			} catch {
				// Already closed
			}
		}
	});

	it("enforces streaming 413 cutoff, X-Content-Sha256, strict JSON validation, r2_key omission, and revision Content-Length", async () => {
		// 1. X-Content-Sha256 validation (valid, mismatch -> 400, malformed -> 400)
		const content = "Verified integrity payload";
		const goodSha = await sha256Hex(content);
		const badShaRes = await SELF.fetch("https://example.com/sync/file?path=Hardening/Sha.md", {
			method: "PUT",
			headers: { ...SYNC_HEADERS, "X-Content-Sha256": "0".repeat(64) },
			body: content,
		});
		expect(badShaRes.status).toBe(400);

		const malformedShaRes = await SELF.fetch(
			"https://example.com/sync/file?path=Hardening/Sha.md",
			{
				method: "PUT",
				headers: { ...SYNC_HEADERS, "X-Content-Sha256": "not-a-sha" },
				body: content,
			},
		);
		expect(malformedShaRes.status).toBe(400);

		const goodShaRes = await SELF.fetch("https://example.com/sync/file?path=Hardening/Sha.md", {
			method: "PUT",
			headers: { ...SYNC_HEADERS, "X-Content-Sha256": goodSha },
			body: content,
		});
		expect(goodShaRes.status).toBe(200);
		const goodJson = await goodShaRes.json<{ file: Record<string, unknown> }>();
		expect("r2_key" in goodJson.file).toBe(false);

		// 2. /sync/files and /sync/changes omit internal r2_key
		const filesRes = await SELF.fetch("https://example.com/sync/files?prefix=Hardening", {
			headers: SYNC_HEADERS,
		});
		const filesJson = await filesRes.json<{ files: Array<Record<string, unknown>> }>();
		expect(filesJson.files.length).toBeGreaterThanOrEqual(1);
		expect(filesJson.files.every((f) => !("r2_key" in f))).toBe(true);

		const changesRes = await SELF.fetch("https://example.com/sync/changes?since=0", {
			headers: SYNC_HEADERS,
		});
		const changesJson = await changesRes.json<{ changes: Array<Record<string, unknown>> }>();
		expect(changesJson.changes.every((f) => !("r2_key" in f))).toBe(true);

		// 3. Overwrite to create a revision and verify GET /sync/revision includes Content-Length
		const overwriteRes = await SELF.fetch(
			"https://example.com/sync/file?path=Hardening/Sha.md&baseVersion=1",
			{
				method: "PUT",
				headers: { ...SYNC_HEADERS, "X-Device-Id": "second-device" },
				body: "Updated version 2",
			},
		);
		expect(overwriteRes.status).toBe(200);
		const revRes = await SELF.fetch(
			"https://example.com/sync/revision?path=Hardening/Sha.md&version=1",
			{ headers: SYNC_HEADERS },
		);
		expect(revRes.status).toBe(200);
		expect(Number(revRes.headers.get("content-length"))).toBe(content.length);

		// 4. Strict JSON type validation returns 400 (never 500)
		for (const [endpoint, body] of [
			["/sync/multipart/start", { path: "a.bin", contentType: 123 }],
			["/sync/multipart/start", { path: "a.bin", sha256: 123 }],
			["/sync/multipart/start", { path: "a.bin", size: -5 }],
			[
				"/sync/multipart/complete",
				{ path: 123, uploadId: "u1", sha256: goodSha, parts: [{ partNumber: 1, etag: "e1" }] },
			],
			[
				"/sync/multipart/complete",
				{
					path: "a.bin",
					uploadId: "u1",
					sha256: goodSha,
					parts: [
						{ partNumber: 1, etag: "e1" },
						{ partNumber: 1, etag: "e2" },
					],
				},
			],
			[
				"/sync/multipart/complete",
				{
					path: "a.bin",
					uploadId: "u1",
					sha256: goodSha,
					parts: [{ partNumber: 10001, etag: "e1" }],
				},
			],
			["/sync/multipart/abort", { path: 123, uploadId: {} }],
			["/sync/restore", { path: 123, version: 1 }],
		] as const) {
			const res = await SELF.fetch(`https://example.com${endpoint}`, {
				method: "POST",
				headers: { ...SYNC_HEADERS, "Content-Type": "application/json" },
				body: JSON.stringify(body),
			});
			expect(res.status, `${endpoint} should reject malformed payload with 400`).toBe(400);
		}

		// 5. PUT /sync/multipart/part rejects unknown uploadId with 404 before buffering,
		//    and rejects chunked streams exceeding MAX_MULTIPART_PART_BYTES with 413 without Content-Length
		const missingUploadPart = await SELF.fetch(
			"https://example.com/sync/multipart/part?path=Hardening/Miss.bin&uploadId=nonexistent&partNumber=1",
			{ method: "PUT", headers: SYNC_HEADERS, body: "abc" },
		);
		expect(missingUploadPart.status).toBe(404);

		const startChunked = await SELF.fetch("https://example.com/sync/multipart/start", {
			method: "POST",
			headers: { ...SYNC_HEADERS, "Content-Type": "application/json" },
			body: JSON.stringify({ path: "Hardening/ChunkedLimit.bin" }),
		});
		expect(startChunked.status).toBe(200);
		const { uploadId: chunkUploadId } = await startChunked.json<{ uploadId: string }>();

		const chunkSize = 1024 * 1024;
		const maxChunks = Math.ceil(MAX_MULTIPART_PART_BYTES / chunkSize) + 2;
		let sentChunks = 0;
		const oversizeStream = new ReadableStream<Uint8Array>({
			pull(controller) {
				if (sentChunks >= maxChunks) {
					controller.close();
					return;
				}
				sentChunks++;
				controller.enqueue(new Uint8Array(chunkSize));
			},
		});
		const oversizePartRes = await SELF.fetch(
			`https://example.com/sync/multipart/part?path=Hardening/ChunkedLimit.bin&uploadId=${encodeURIComponent(chunkUploadId)}&partNumber=1`,
			{
				method: "PUT",
				headers: SYNC_HEADERS,
				body: oversizeStream,
			},
		);
		expect(oversizePartRes.status).toBe(413);
		await SELF.fetch("https://example.com/sync/multipart/abort", {
			method: "POST",
			headers: { ...SYNC_HEADERS, "Content-Type": "application/json" },
			body: JSON.stringify({ path: "Hardening/ChunkedLimit.bin", uploadId: chunkUploadId }),
		});

		// 6. Multipart fail-fast expected_sha256 mismatch & small text multipart search indexing
		const textPayload = "Multipart searchable unique token: zircon-nebula-77\n";
		const textBytes = new TextEncoder().encode(textPayload);
		const textSha = await sha256Hex(textBytes);

		const startMismatch = await SELF.fetch("https://example.com/sync/multipart/start", {
			method: "POST",
			headers: { ...SYNC_HEADERS, "Content-Type": "application/json" },
			body: JSON.stringify({
				path: "Hardening/FastFail.md",
				sha256: textSha,
				size: textBytes.byteLength,
			}),
		});
		const { uploadId: mmUploadId } = await startMismatch.json<{ uploadId: string }>();
		const mmComplete = await SELF.fetch("https://example.com/sync/multipart/complete", {
			method: "POST",
			headers: { ...SYNC_HEADERS, "Content-Type": "application/json" },
			body: JSON.stringify({
				path: "Hardening/FastFail.md",
				uploadId: mmUploadId,
				sha256: "f".repeat(64),
				parts: [{ partNumber: 1, etag: "fake-etag" }],
			}),
		});
		expect(mmComplete.status).toBe(400);
		const mmRow = await env.VAULT_DB.prepare(`SELECT 1 FROM multipart_uploads WHERE upload_id = ?`)
			.bind(mmUploadId)
			.first();
		expect(mmRow).toBeNull();

		const startTextMp = await SELF.fetch("https://example.com/sync/multipart/start", {
			method: "POST",
			headers: { ...SYNC_HEADERS, "Content-Type": "application/json" },
			body: JSON.stringify({
				path: "Hardening/MpIndexed.md",
				sha256: textSha,
				size: textBytes.byteLength,
			}),
		});
		const { uploadId: txtUploadId } = await startTextMp.json<{ uploadId: string }>();
		const txtPartRes = await SELF.fetch(
			`https://example.com/sync/multipart/part?path=Hardening/MpIndexed.md&uploadId=${encodeURIComponent(txtUploadId)}&partNumber=1`,
			{ method: "PUT", headers: SYNC_HEADERS, body: textBytes },
		);
		const txtPart = await txtPartRes.json<{ partNumber: number; etag: string }>();
		const txtComplete = await SELF.fetch("https://example.com/sync/multipart/complete", {
			method: "POST",
			headers: { ...SYNC_HEADERS, "Content-Type": "application/json" },
			body: JSON.stringify({
				path: "Hardening/MpIndexed.md",
				uploadId: txtUploadId,
				sha256: textSha,
				parts: [txtPart],
			}),
		});
		expect(txtComplete.status).toBe(200);
		const idxRow = await env.VAULT_DB.prepare(
			`SELECT content FROM note_search_index WHERE path = 'Hardening/MpIndexed.md'`,
		).first<{ content: string }>();
		expect(idxRow?.content).toContain("zircon-nebula-77");

		// 7. GET /sync/file detects non-Range object.size !== meta.size drift with 409
		await env.VAULT_DB.prepare(
			`UPDATE files SET size = 99999 WHERE path = 'Hardening/Sha.md'`,
		).run();
		const driftRes = await SELF.fetch("https://example.com/sync/file?path=Hardening/Sha.md", {
			headers: SYNC_HEADERS,
		});
		expect(driftRes.status).toBe(409);

		// 8. PUT /sync/r2-quota-policy does not invoke external Cloudflare /r2/metrics API
		let metricsCalls = 0;
		const origFetch = globalThis.fetch;
		globalThis.fetch = async (input) => {
			const u =
				typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (u.includes("/r2/metrics")) metricsCalls++;
			return origFetch(input);
		};
		try {
			const policyRes = await SELF.fetch("https://example.com/sync/r2-quota-policy", {
				method: "PUT",
				headers: { ...SYNC_HEADERS, "Content-Type": "application/json" },
				body: JSON.stringify({ quotaStopPercent: 95 }),
			});
			expect(policyRes.status).toBe(200);
			expect(metricsCalls).toBe(0);
		} finally {
			globalThis.fetch = origFetch;
		}
	});

	it("breaks 507 deadlock via stale multipart GC, allows zero-copy >25MB moves under 507, and runs scheduled() GC", async () => {
		const vault = new VaultService(env);
		await vault.ensureSchema();

		// 1. Zero-copy move for >25MB objects/* file reuses r2_key and is exempt from 507
		const bigKey = `objects/zero-copy-${crypto.randomUUID()}`;
		const bigBody = new Uint8Array(1024).fill(42);
		await env.VAULT_BUCKET.put(bigKey, bigBody);
		const seqRow = await env.VAULT_DB.prepare(
			`UPDATE sync_meta SET value = value + 1 WHERE key = 'last_seq' RETURNING value`,
		).first<{ value: number }>();
		await env.VAULT_DB.prepare(
			`INSERT INTO files (path, sha256, size, content_type, version, seq, deleted, updated_at, updated_by, r2_key)
			 VALUES ('BigMove/Src.bin', ?, ?, 'application/octet-stream', 1, ?, 0, ?, 'dev-a', ?)`,
		)
			.bind(await sha256Hex(bigBody), 26 * 1024 * 1024, seqRow!.value, Date.now(), bigKey)
			.run();

		// Push quota usage to 96%
		const seqRow2 = await env.VAULT_DB.prepare(
			`UPDATE sync_meta SET value = value + 1 WHERE key = 'last_seq' RETURNING value`,
		).first<{ value: number }>();
		await env.VAULT_DB.prepare(
			`INSERT INTO files (path, sha256, size, content_type, version, seq, deleted, updated_at, updated_by)
			 VALUES ('BigMove/QuotaBlocker.bin', ?, 9600000000, 'application/octet-stream', 1, ?, 0, ?, 'test')`,
		)
			.bind("e".repeat(64), seqRow2!.value, Date.now())
			.run();
		await SELF.fetch("https://example.com/sync/r2-usage?refresh=1", { headers: SYNC_HEADERS });

		// >25MB objects/* move succeeds even at 96% quota and reuses exact r2_key without copying
		const moveRes = await SELF.fetch("https://example.com/sync/move", {
			method: "POST",
			headers: { ...SYNC_HEADERS, "Content-Type": "application/json" },
			body: JSON.stringify({ fromPath: "BigMove/Src.bin", toPath: "BigMove/Dst.bin" }),
		});
		expect(moveRes.status).toBe(200);
		const dstRow = await env.VAULT_DB.prepare(
			`SELECT r2_key FROM files WHERE path = 'BigMove/Dst.bin'`,
		).first<{ r2_key: string | null }>();
		expect(dstRow?.r2_key).toBe(bigKey);
		expect(await env.VAULT_BUCKET.head(bigKey)).not.toBeNull();

		// Clean up quota blocker
		await env.VAULT_DB.prepare(
			`DELETE FROM files WHERE path IN ('BigMove/QuotaBlocker.bin', 'BigMove/Dst.bin', 'BigMove/Src.bin')`,
		).run();
		await env.VAULT_BUCKET.delete(bigKey);
		await SELF.fetch("https://example.com/sync/r2-usage?refresh=1", { headers: SYNC_HEADERS });

		// 2. Stale multipart deadlock recovery inside assertWithinR2Quota
		await env.VAULT_DB.prepare(
			`INSERT INTO multipart_uploads (upload_id, path, r2_key, created_at)
			 VALUES ('deadlock-mp-1', 'Deadlock/File.bin', 'objects/deadlock-mp-1', ?)`,
		)
			.bind(Date.now() - 48 * 60 * 60 * 1000)
			.run();

		let apiCall = 0;
		const origFetch = globalThis.fetch;
		globalThis.fetch = async (input) => {
			const u =
				typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (u.includes("/r2/metrics")) {
				apiCall++;
				// First call reports 97% (with leaked uploaded parts); after GC refresh reports 50%
				const uploaded = apiCall === 1 ? 4_700_000_000 : 0;
				return new Response(
					JSON.stringify({
						success: true,
						result: {
							standard: {
								published: { objects: 10, payloadSize: 5_000_000_000 },
								uploaded: { objects: apiCall === 1 ? 1 : 0, payloadSize: uploaded },
							},
						},
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			return origFetch(input);
		};
		try {
			await expect(
				vault.assertWithinR2Quota({
					accountId: "deadlock-acct",
					apiToken: "fake-token",
					incomingBytes: 1000,
				}),
			).resolves.toBeUndefined();
			expect(apiCall).toBe(2);
			const remaining = await env.VAULT_DB.prepare(
				`SELECT 1 FROM multipart_uploads WHERE upload_id = 'deadlock-mp-1'`,
			).first();
			expect(remaining).toBeNull();
		} finally {
			globalThis.fetch = origFetch;
		}

		// 3. pruneExpiredDeletedRevisions keeps newest snapshot and prunes >90d older ones; scheduled() runs cleanly
		await vault.putFile({ path: "DeletedRev/Old.md", data: "v1", updatedBy: "dev-a" });
		await vault.deleteFile({ path: "DeletedRev/Old.md", updatedBy: "dev-a" });
		const ancient = Date.now() - 120 * 24 * 60 * 60 * 1000;
		await env.VAULT_BUCKET.put("objects/ancient-rev-1", "old-1");
		await env.VAULT_BUCKET.put("objects/ancient-rev-2", "old-2");
		await env.VAULT_DB.batch([
			env.VAULT_DB.prepare(
				`INSERT INTO revisions (path, version, sha256, size, r2_key, reason, created_at, created_by)
				 VALUES ('DeletedRev/Old.md', 100, ?, 5, 'objects/ancient-rev-1', 'overwrite', ?, 'dev-a')`,
			).bind("1".repeat(64), ancient - 2000),
			env.VAULT_DB.prepare(
				`INSERT INTO revisions (path, version, sha256, size, r2_key, reason, created_at, created_by)
				 VALUES ('DeletedRev/Old.md', 101, ?, 5, 'objects/ancient-rev-2', 'delete', ?, 'dev-a')`,
			).bind("2".repeat(64), ancient - 1000),
		]);

		await workerEntry.scheduled!(
			{ scheduledTime: Date.now(), cron: "0 3 * * *", noRetry() {} },
			env,
			{
				waitUntil() {},
				passThroughOnException() {},
				props: {},
			} as unknown as ExecutionContext,
		);
		const afterSchedRevs = await vault.listRevisions("DeletedRev/Old.md", 20);
		// v101 (newest) stays; ancient older revisions (v100) are pruned
		expect(afterSchedRevs.some((r) => r.version === 101)).toBe(true);
		expect(afterSchedRevs.some((r) => r.version === 100)).toBe(false);
		expect(await env.VAULT_BUCKET.head("objects/ancient-rev-1")).toBeNull();
	});

	it("blocks nested protected paths in listFiles/searchNotes, verifies >6-term search, caps AGENTS.md at 512KB, and creates perf indexes", async () => {
		const vault = new VaultService(env);
		await vault.ensureSchema();

		// Verify 0003 perf indexes exist
		const idxRes = await env.VAULT_DB.prepare(
			`SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_files_deleted_updated', 'idx_files_lower_path', 'idx_revisions_path_version_id')`,
		).all<{ name: string }>();
		expect((idxRes.results ?? []).map((r) => r.name).sort()).toEqual([
			"idx_files_deleted_updated",
			"idx_files_lower_path",
			"idx_revisions_path_version_id",
		]);

		// Nested protected paths and 8.3 short aliases are excluded from listFiles(excludeProtected) & searchNotes
		await vault.putFile({
			path: "SubVault/.obsidian/plugins/secret/data.json",
			data: '{"secret":"nested-obsidian-token-xyz"}',
			updatedBy: "dev-a",
		});
		await vault.putFile({
			path: "Archive/.trash/hidden.md",
			data: "nested-trash-token-xyz",
			updatedBy: "dev-a",
		});
		await vault.putFile({
			path: "OBSIDI~1/alias-config.json",
			data: '{"token":"alias-secret-xyz"}',
			updatedBy: "dev-a",
		});
		await vault.putFile({
			path: "Visible/MultiTerm.md",
			data: "alpha beta gamma delta epsilon zeta eta",
			updatedBy: "dev-a",
		});

		const listed = await vault.listFiles({ excludeProtected: true });
		const listedPaths = listed.map((f) => f.path);
		expect(listedPaths).toContain("Visible/MultiTerm.md");
		expect(listedPaths).not.toContain("SubVault/.obsidian/plugins/secret/data.json");
		expect(listedPaths).not.toContain("Archive/.trash/hidden.md");
		expect(listedPaths).not.toContain("OBSIDI~1/alias-config.json");

		const secretHits = await vault.searchNotes({ query: "nested-obsidian-token-xyz" });
		expect(secretHits).toEqual([]);

		// >6-term query must verify terms 7+ (no false positive when 7th term is absent)
		const match7 = await vault.searchNotes({
			query: "alpha beta gamma delta epsilon zeta eta",
		});
		expect(match7.some((r) => r.path === "Visible/MultiTerm.md")).toBe(true);
		const miss7 = await vault.searchNotes({
			query: "alpha beta gamma delta epsilon zeta nonexistentterm7",
		});
		expect(miss7.some((r) => r.path === "Visible/MultiTerm.md")).toBe(false);

		// SQL-aggregated getVaultStats excludes protected paths and computes accurate totals
		const stats = await vault.getVaultStats();
		expect(stats.totalFiles).toBeGreaterThanOrEqual(1);
		expect(stats.recentFiles.length).toBeLessThanOrEqual(10);
		expect(stats.recentFiles.some((f) => f.path.includes(".obsidian"))).toBe(false);

		// Oversized AGENTS.md (>512 KB) is ignored by getAgentsMarkdown()
		await vault.putFile({
			path: "AGENTS.md",
			data: "A".repeat(600 * 1024),
			updatedBy: "dev-a",
		});
		expect(await vault.getAgentsMarkdown()).toBeNull();
		await vault.deleteFile({ path: "AGENTS.md", updatedBy: "dev-a" });

		// listFiles / listFilePaths / listTreeEntries preserve 5001 (5000+1) truncation probe limit and cap runaway values
		const boundLimits: number[] = [];
		const spyDb = {
			prepare(sql: string) {
				return {
					bind(...args: unknown[]) {
						if (/LIMIT \?/.test(sql) && typeof args[args.length - 1] === "number") {
							boundLimits.push(args[args.length - 1] as number);
						}
						return {
							all: async () => ({ results: [] }),
							first: async () => null,
							run: async () => ({ meta: { changes: 0 } }),
						};
					},
					all: async () => ({ results: [] }),
					first: async () => null,
					run: async () => ({ meta: { changes: 0 } }),
				};
			},
			batch: async (stmts: unknown[]) =>
				stmts.length === 2
					? [
							{ results: [{ name: "r2_key" }] },
							{ results: [{ name: "path_lower" }, { name: "content_lower" }] },
						]
					: stmts.map(() => ({ results: [] })),
		} as unknown as D1Database;
		const probeVault = new VaultService({ VAULT_DB: spyDb, VAULT_BUCKET: env.VAULT_BUCKET });
		await probeVault.listFiles({ limit: 5001 });
		await probeVault.listFilePaths(undefined, 5001);
		await probeVault.listTreeEntries(undefined, 5001);
		await probeVault.listFilePaths(undefined, 99999);
		expect(boundLimits).toEqual([5001, 5001, 5001, 5005]);
	});

	it("hardens OAuth consent cookie-before-password, scope pre-check, trimmed secrets, GET /authorize RL, and HSTS", async () => {
		const ip = "203.0.113.150";
		const regRes = await SELF.fetch("https://example.com/oauth/register", {
			method: "POST",
			headers: { "Content-Type": "application/json", "CF-Connecting-IP": ip },
			body: JSON.stringify({
				client_name: "Hardening OAuth Client",
				redirect_uris: ["http://127.0.0.1:43299/callback"],
				grant_types: ["authorization_code", "refresh_token"],
				response_types: ["code"],
				token_endpoint_auth_method: "none",
			}),
		});
		expect(regRes.status).toBe(201);
		expect(regRes.headers.get("strict-transport-security")).toContain("max-age=31536000");
		expect(regRes.headers.get("x-content-type-options")).toBe("nosniff");
		const client = await regRes.json<{ client_id: string }>();

		const challenge = await pkceChallenge("hardening-pkce-verifier-0123456789abcdef0123456789");
		const authUrl = new URL("https://example.com/authorize");
		authUrl.searchParams.set("response_type", "code");
		authUrl.searchParams.set("client_id", client.client_id);
		authUrl.searchParams.set("redirect_uri", "http://127.0.0.1:43299/callback");
		authUrl.searchParams.set("scope", "mcp:read");
		authUrl.searchParams.set("state", "st1");
		authUrl.searchParams.set("code_challenge", challenge);
		authUrl.searchParams.set("code_challenge_method", "S256");

		// GET /authorize pre-checks ONLY requested mcp:read (not mcp:write) and sends HSTS
		const getRes = await SELF.fetch(authUrl.toString(), {
			headers: { "CF-Connecting-IP": ip },
		});
		expect(getRes.status).toBe(200);
		expect(getRes.headers.get("strict-transport-security")).toContain("max-age=31536000");
		const html = await getRes.text();
		expect(html).toMatch(/value="mcp:read"[\s\S]{0,80}\bchecked\b/);
		expect(html).not.toMatch(/value="mcp:write"[\s\S]{0,80}\bchecked\b/);

		// POST /authorize WITHOUT consent cookie returns 400 even with WRONG password (closes password oracle)
		const oracleProbe = await SELF.fetch("https://example.com/authorize", {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded", "CF-Connecting-IP": ip },
			body: new URLSearchParams({
				handle: "fake-handle",
				decision: "approve",
				password: "definitely-wrong-password",
			}).toString(),
		});
		expect(oracleProbe.status).toBe(400);

		// Forged prefix cookie or self-computed cookie for a non-existent transaction also returns 400 before password check
		const forgedPrefixProbe = await SELF.fetch("https://example.com/authorize", {
			method: "POST",
			headers: {
				"Content-Type": "application/x-www-form-urlencoded",
				Cookie: "__Host-oauth-consent-deadbeef=fake",
				"CF-Connecting-IP": ip,
			},
			body: new URLSearchParams({
				handle: "fake-handle",
				decision: "approve",
				password: "definitely-wrong-password",
			}).toString(),
		});
		expect(forgedPrefixProbe.status).toBe(400);

		const fakeHandleHash = await sha256Hex("nonexistent-handle");
		const missingTxnProbe = await SELF.fetch("https://example.com/authorize", {
			method: "POST",
			headers: {
				"Content-Type": "application/x-www-form-urlencoded",
				Cookie: `__Host-oauth-consent-${fakeHandleHash.slice(0, 16)}=${fakeHandleHash}`,
				"CF-Connecting-IP": ip,
			},
			body: new URLSearchParams({
				handle: "nonexistent-handle",
				decision: "approve",
				password: "definitely-wrong-password",
			}).toString(),
		});
		expect(missingTxnProbe.status).toBe(400);

		// Secrets with trailing newline still authenticate cleanly on /sync and /authorize
		const paddedSync = `${TEST_SYNC_TOKEN}\n`;
		expect(isConfiguredSecretValid(paddedSync)).toBe(true);
		expect(normalizeSecret(paddedSync)).toBe(TEST_SYNC_TOKEN);
		const syncApp = createSyncRouter();
		const syncOk = await syncApp.fetch(
			new Request("https://example.com/status", {
				headers: {
					Authorization: `Bearer ${TEST_SYNC_TOKEN}`,
					"CF-Connecting-IP": "203.0.113.151",
				},
			}),
			{ ...env, SYNC_TOKEN: paddedSync },
		);
		expect(syncOk.status).toBe(200);

		const cookie = extractSetCookie(getRes);
		const handle = html.match(/name="handle"\s+value="([^"]+)"/)![1];
		let approvedCalled = false;
		const paddedAuthRes = await handleOAuthAuthorize(
			new Request("https://example.com/authorize", {
				method: "POST",
				headers: {
					"Content-Type": "application/x-www-form-urlencoded",
					Cookie: cookie,
					"CF-Connecting-IP": "203.0.113.152",
				},
				body: new URLSearchParams({
					handle,
					decision: "approve",
					password: TEST_ADMIN_PASSWORD,
					scope: "mcp:read",
				}).toString(),
			}),
			{ ...env, ADMIN_PASSWORD: `${TEST_ADMIN_PASSWORD}\r\n` },
			{
				approveConsent: async () => {
					approvedCalled = true;
					return {
						request: {
							responseType: "code",
							clientId: client.client_id,
							redirectUri: "http://127.0.0.1:43299/callback",
							scope: ["mcp:read"],
							state: "st1",
						},
						headers: new Headers(),
					};
				},
				completeAuthorization: async () => ({
					redirectTo: "http://127.0.0.1:43299/callback?code=ok&state=st1",
				}),
			} as unknown as Parameters<typeof handleOAuthAuthorize>[2],
		);
		expect(approvedCalled).toBe(true);
		expect(paddedAuthRes.status).toBe(302);
		expect(paddedAuthRes.headers.get("strict-transport-security")).toContain("max-age=31536000");

		// GET /authorize rate limit kicks in after 30 requests per IP
		const getRlIp = "203.0.113.153";
		for (let i = 0; i < 30; i++) {
			const r = await SELF.fetch(authUrl.toString(), {
				headers: { "CF-Connecting-IP": getRlIp },
			});
			expect(r.status).toBe(200);
		}
		const getBlocked = await SELF.fetch(authUrl.toString(), {
			headers: { "CF-Connecting-IP": getRlIp },
		});
		expect(getBlocked.status).toBe(429);
		expect(Number(getBlocked.headers.get("retry-after"))).toBeGreaterThan(0);
	});

	it("preserves frontmatter comments/CRLF/BOM and hardens MIME & deviceId sanitization", () => {
		// Comment stays in place rather than jumping to bottom; special keys & control chars quoted
		const commented = "---\n# Section A\ntitle: Old\n# Section B\nstatus: draft\n---\nBody\n";
		const merged = mergeFrontmatter(commented, {
			title: "New\u0007Bell",
			"...": "ellipsis",
			"a,b": "comma-key",
		});
		const idxSecA = merged.indexOf("# Section A");
		const idxTitle = merged.indexOf('title: "New\\u0007Bell"');
		const idxSecB = merged.indexOf("# Section B");
		const idxStatus = merged.indexOf("status: draft");
		expect(idxSecA).toBeGreaterThan(-1);
		expect(idxTitle).toBeGreaterThan(idxSecA);
		expect(idxSecB).toBeGreaterThan(idxTitle);
		expect(idxStatus).toBeGreaterThan(idxSecB);
		expect(merged).toContain('"...": ellipsis');
		expect(merged).toContain('"a,b": "comma-key"');

		// prependAfterFrontmatter preserves CRLF and UTF-8 BOM
		const bomCrlf = "\uFEFFLine 1\r\nLine 2\r\n";
		expect(prependAfterFrontmatter(bomCrlf, "Top", true)).toBe("\uFEFFTop\r\nLine 1\r\nLine 2\r\n");
		expect(prependAfterFrontmatter(bomCrlf, "Top", false)).toBe(
			"\uFEFFTop\r\nLine 1\r\nLine 2\r\n",
		);

		// MIME sanitization & YAML guessContentType
		expect(guessContentType("config.yaml")).toBe("text/yaml; charset=utf-8");
		expect(guessContentType("config.yml")).toBe("text/yaml; charset=utf-8");
		expect(sanitizeContentType("application/mathml+xml", "formula.bin")).toBe(
			"application/octet-stream",
		);
		expect(sanitizeContentType("text/xsl", "style.bin")).toBe("application/octet-stream");
		expect(sanitizeContentType("multipart/x-mixed-replace", "stream.bin")).toBe(
			"application/octet-stream",
		);
		expect(sanitizeContentType("a/b/c", "note.md")).toBe("text/markdown; charset=utf-8");
		expect(sanitizeContentType(`text/plain; x=${"a".repeat(300)}`, "note.md")).toBe(
			"text/markdown; charset=utf-8",
		);

		// sanitizeDeviceId never leaves truncated %XX percent sequences at 128-char boundary
		const longCn = "设".repeat(30); // 30 * 9 = 270 encoded chars -> truncated near 128
		const safeDev = sanitizeDeviceId(longCn);
		expect(safeDev.length).toBeLessThanOrEqual(128);
		expect(/%(?:[0-9A-Fa-f])?$/.test(safeDev)).toBe(false);
	});
});
