import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RequestUrlParam, RequestUrlResponse } from "obsidian";

const { mockRequestUrl } = vi.hoisted(() => ({
	mockRequestUrl: vi.fn<(param: RequestUrlParam) => Promise<RequestUrlResponse>>(),
}));

vi.mock("obsidian", () => ({
	requestUrl: mockRequestUrl,
}));

import {
	ApiHttpError,
	CloudSyncApiClient,
	DEFAULT_CHUNK_BYTES,
	MULTIPART_THRESHOLD_BYTES,
	QuotaExceededApiError,
	RequestAbortedError,
} from "../src/api-client";
import { sha256Hex } from "../src/crypto";
import {
	CONNECT_TIMEOUT_MS,
	HEARTBEAT_INTERVAL_MS,
	PONG_TIMEOUT_MS,
	RealtimeSyncClient,
	type RealtimeRemoteEvent,
	type RealtimeState,
	type RealtimeStateMeta,
} from "../src/realtime";

function jsonResponse(status: number, body: unknown, text?: string): RequestUrlResponse {
	const rawText = text ?? JSON.stringify(body);
	return {
		status,
		headers: {},
		arrayBuffer: new ArrayBuffer(0),
		json: body,
		text: rawText,
	};
}

describe("CloudSyncApiClient and RealtimeSyncClient security", () => {
	beforeEach(() => {
		vi.stubGlobal("window", globalThis);
		mockRequestUrl.mockReset();
	});

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("rejects non-loopback HTTP URLs before sending credentials while allowing HTTPS and loopback", async () => {
		const remoteHttpClient = new CloudSyncApiClient("http://sync.example.com", "secret", "dev");
		await expect(remoteHttpClient.checkStatus()).rejects.toThrow(/HTTPS/i);
		expect(mockRequestUrl).not.toHaveBeenCalled();

		mockRequestUrl.mockResolvedValueOnce(jsonResponse(200, { ok: true, latestSeq: 12 }));
		const localHttpClient = new CloudSyncApiClient(
			"http://127.0.0.1:8787/",
			"secret",
			"mac\r\nX-Injected: bad",
		);
		const statusRes = await localHttpClient.checkStatus();
		expect(statusRes).toEqual({ ok: true, latestSeq: 12 });
		expect(mockRequestUrl).toHaveBeenCalledTimes(1);
		expect(mockRequestUrl.mock.calls[0]?.[0].url).toBe("http://127.0.0.1:8787/sync/status");
		expect(mockRequestUrl.mock.calls[0]?.[0].headers?.["X-Device-Id"]).toBe("macX-Injected: bad");
	});

	it("does not retry HTTP 507 Insufficient Storage and truncates long raw error bodies", async () => {
		const longText = "x".repeat(450);
		mockRequestUrl.mockResolvedValueOnce(jsonResponse(507, { error: "quota" }, longText));

		const client = new CloudSyncApiClient("https://sync.example.com", "secret", "dev");
		let caught: Error | null = null;
		try {
			await client.putFile("Notes/big.md", new Uint8Array([1, 2, 3]).buffer, 0);
		} catch (err) {
			caught = err as Error;
		}
		expect(caught).toBeInstanceOf(Error);
		expect(caught).toBeInstanceOf(QuotaExceededApiError);
		expect((caught as QuotaExceededApiError).status).toBe(507);
		expect(mockRequestUrl).toHaveBeenCalledTimes(1);
		expect(caught!.message).toContain("(507)");
		expect(caught!.message.length).toBeLessThan(260);
		expect(caught!.message.endsWith("…")).toBe(true);
	});

	it("retries transient 503 responses before succeeding", async () => {
		vi.useFakeTimers();
		mockRequestUrl
			.mockResolvedValueOnce(jsonResponse(503, { error: "busy" }, "Service Unavailable"))
			.mockResolvedValueOnce(jsonResponse(200, { ok: true, latestSeq: 99 }));

		const client = new CloudSyncApiClient("https://sync.example.com", "secret", "dev");
		const promise = client.checkStatus();
		await vi.advanceTimersByTimeAsync(1000);
		const res = await promise;
		vi.useRealTimers();

		expect(res).toEqual({ ok: true, latestSeq: 99 });
		expect(mockRequestUrl).toHaveBeenCalledTimes(2);
	});

	it("blocks non-loopback ws:// / http:// in RealtimeSyncClient before requesting a ticket", async () => {
		const getTicket = vi.fn(async () => "ticket-123");
		const logs: string[] = [];

		class MockWebSocket {
			static OPEN = 1;
			static CONNECTING = 0;
			readyState = 0;
			constructor(public url: string) {}
			addEventListener() {}
			close() {}
			send() {}
		}
		vi.stubGlobal("WebSocket", MockWebSocket);

		const client = new RealtimeSyncClient({
			getConfig: () => ({ serverUrl: "http://remote.example.com", deviceId: "dev\r\n1" }),
			getTicket,
			getLastSeq: () => 0,
			onRemoteChange: () => {},
			onLog: (m) => logs.push(m),
		});

		client.connect();
		await Promise.resolve();
		expect(getTicket).not.toHaveBeenCalled();
		expect(client.getState()).toBe("disconnected");
		expect(logs.some((l) => /HTTPS|WSS/i.test(l))).toBe(true);
	});

	it("connects RealtimeSyncClient over ws:// for loopback and sanitizes deviceId", async () => {
		const openedUrls: string[] = [];
		class MockWebSocket {
			static OPEN = 1;
			static CONNECTING = 0;
			readyState = 0;
			constructor(url: string) {
				openedUrls.push(url);
			}
			addEventListener() {}
			close() {}
			send() {}
		}
		vi.stubGlobal("WebSocket", MockWebSocket);

		const client = new RealtimeSyncClient({
			getConfig: () => ({ serverUrl: "http://localhost:8787/", deviceId: "mac\r\n01" }),
			getTicket: async () => "abc123ticket",
			getLastSeq: () => 0,
			onRemoteChange: () => {},
		});

		client.connect();
		await Promise.resolve();
		await Promise.resolve();
		expect(openedUrls).toEqual(["ws://localhost:8787/sync/ws?ticket=abc123ticket&deviceId=mac01"]);
		client.disconnect();
	});

	it("sends quotaStopPercent and quotaGb in PUT /sync/r2-quota-policy", async () => {
		mockRequestUrl.mockResolvedValueOnce(
			jsonResponse(200, { ok: true, quotaStopPercent: 90, quotaGb: 20 }),
		);
		const client = new CloudSyncApiClient("https://sync.example.com", "secret", "dev-1");
		await client.setR2QuotaPolicy({ quotaStopPercent: 90, quotaGb: 20 });

		expect(mockRequestUrl).toHaveBeenCalledTimes(1);
		const req = mockRequestUrl.mock.calls[0]?.[0];
		expect(req?.url).toBe("https://sync.example.com/sync/r2-quota-policy");
		expect(req?.method).toBe("PUT");
		expect(typeof req?.body).toBe("string");
		expect(JSON.parse(req?.body as string)).toEqual({ quotaStopPercent: 90, quotaGb: 20 });
	});

	it("rejects corrupted single-shot downloads on SHA-256 mismatch and rejects mid-download version changes on chunked Range downloads", async () => {
		const client = new CloudSyncApiClient("https://sync.example.com", "secret", "dev-1");
		const corruptBytes = new TextEncoder().encode("corrupted-payload").buffer;
		mockRequestUrl.mockResolvedValueOnce({
			status: 200,
			headers: { "X-Vault-Sha256": "f".repeat(64) },
			arrayBuffer: corruptBytes,
			json: null,
			text: "",
		});
		await expect(client.downloadFile("Notes/corrupt.md")).rejects.toThrow(/integrity mismatch/i);

		const chunkSize = 10 * 1024 * 1024;
		const tailSize = 6 * 1024 * 1024;
		mockRequestUrl
			.mockResolvedValueOnce({
				status: 206,
				headers: {
					"X-Vault-Version": "1",
					"X-Vault-Sha256": "a".repeat(64),
				},
				arrayBuffer: new ArrayBuffer(chunkSize),
				json: null,
				text: "",
			})
			.mockResolvedValueOnce({
				status: 206,
				headers: {
					"X-Vault-Version": "2",
					"X-Vault-Sha256": "b".repeat(64),
				},
				arrayBuffer: new ArrayBuffer(tailSize),
				json: null,
				text: "",
			});

		await expect(
			client.downloadFile("Media/big.bin", {
				expectedSize: chunkSize + tailSize,
				expectedSha256: "a".repeat(64),
			}),
		).rejects.toThrow(/version change|integrity mismatch/i);
	});

	it("aligns multipart upload threshold <= 25 MB and uses multipart endpoints above threshold", async () => {
		expect(MULTIPART_THRESHOLD_BYTES).toBeLessThanOrEqual(25 * 1024 * 1024);
		expect(MULTIPART_THRESHOLD_BYTES).toBe(15 * 1024 * 1024);

		const bigBuf = new Uint8Array(MULTIPART_THRESHOLD_BYTES + 1).buffer;
		mockRequestUrl.mockResolvedValueOnce(
			jsonResponse(200, {
				unchanged: true,
				file: {
					path: "Media/large.bin",
					sha256: "a".repeat(64),
					size: bigBuf.byteLength,
					content_type: "application/octet-stream",
					version: 1,
					seq: 5,
					deleted: 0,
					updated_at: 1000,
					updated_by: "dev-1",
				},
			}),
		);

		const client = new CloudSyncApiClient("https://sync.example.com", "secret", "dev-1");
		const res = await client.putFile("Media/large.bin", bigBuf, 0, { sha256: "a".repeat(64) });
		expect(res.status).toBe("ok");
		expect(mockRequestUrl).toHaveBeenCalledTimes(1);
		expect(mockRequestUrl.mock.calls[0]?.[0].url).toBe("https://sync.example.com/sync/multipart/start");
	});

	it("enforces 25s heartbeat, 10s pong timeout on heartbeat & reconnectNow, 15s connect timeout, and passes close codes", async () => {
		expect(HEARTBEAT_INTERVAL_MS).toBe(25_000);
		expect(PONG_TIMEOUT_MS).toBe(10_000);
		expect(CONNECT_TIMEOUT_MS).toBe(15_000);

		vi.useFakeTimers();
		try {
			const sockets: FakeSocket[] = [];
			class FakeSocket {
				static CONNECTING = 0;
				static OPEN = 1;
				static CLOSING = 2;
				static CLOSED = 3;
				readyState = FakeSocket.CONNECTING;
				sent: string[] = [];
				closedWith: Array<{ code?: number; reason?: string }> = [];
				listeners = new Map<string, Array<(ev: unknown) => void>>();

				constructor(public url: string) {
					sockets.push(this);
				}

				addEventListener(type: string, cb: (ev: unknown) => void) {
					const list = this.listeners.get(type) ?? [];
					list.push(cb);
					this.listeners.set(type, list);
				}

				emit(type: string, ev: unknown = {}) {
					for (const cb of this.listeners.get(type) ?? []) {
						cb(ev);
					}
				}

				send(data: string) {
					this.sent.push(data);
				}

				close(code?: number, reason?: string) {
					this.readyState = FakeSocket.CLOSED;
					this.closedWith.push({ code, reason });
				}
			}

			vi.stubGlobal("WebSocket", FakeSocket);
			const stateEvents: Array<{ state: RealtimeState; meta?: RealtimeStateMeta }> = [];
			let ticketNum = 0;
			const client = new RealtimeSyncClient({
				getConfig: () => ({ serverUrl: "https://sync.example.com", deviceId: "dev-1" }),
				getTicket: async () => `ticket-${++ticketNum}`,
				getLastSeq: () => 0,
				onRemoteChange: () => {},
				onStateChange: (state, meta) => stateEvents.push({ state, meta }),
			});

			// 1. Connect timeout at 15s aborts stalled CONNECTING socket and reconnects
			client.connect();
			await Promise.resolve();
			await Promise.resolve();
			expect(sockets).toHaveLength(1);
			const firstSock = sockets[0]!;
			await vi.advanceTimersByTimeAsync(CONNECT_TIMEOUT_MS);
			expect(firstSock.closedWith[0]?.code).toBe(4001);
			expect(stateEvents.at(-1)).toMatchObject({ state: "disconnected", meta: { code: 4001 } });

			// 2. Reconnect opens second socket; heartbeat pings at 25s and stays alive when pong arrives
			await vi.advanceTimersByTimeAsync(2600);
			await Promise.resolve();
			expect(sockets).toHaveLength(2);
			const secondSock = sockets[1]!;
			secondSock.readyState = FakeSocket.OPEN;
			secondSock.emit("open");
			expect(stateEvents.at(-1)).toMatchObject({ state: "connected", meta: { reconnected: false } });

			await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS);
			expect(secondSock.sent).toEqual(["ping"]);
			secondSock.emit("message", { data: "pong" });
			await vi.advanceTimersByTimeAsync(PONG_TIMEOUT_MS + 1000);
			expect(client.getState()).toBe("connected");

			// 3. reconnectNow() sends a ping probe; missing pong forces close after 10s
			client.reconnectNow();
			expect(secondSock.sent).toEqual(["ping", "ping"]);
			await vi.advanceTimersByTimeAsync(PONG_TIMEOUT_MS);
			expect(secondSock.closedWith[0]?.code).toBe(4000);
			expect(client.getState()).toBe("disconnected");

			// 4. Reconnect opens third socket with reconnected: true; error+close preserves code 1006
			await vi.advanceTimersByTimeAsync(2600);
			await Promise.resolve();
			expect(sockets).toHaveLength(3);
			const thirdSock = sockets[2]!;
			thirdSock.readyState = FakeSocket.OPEN;
			thirdSock.emit("open");
			expect(stateEvents.at(-1)).toMatchObject({ state: "connected", meta: { reconnected: true } });

			thirdSock.emit("error");
			thirdSock.readyState = FakeSocket.CLOSED;
			thirdSock.emit("close", { code: 1006, wasClean: false });
			expect(stateEvents.at(-1)).toMatchObject({
				state: "disconnected",
				meta: { code: 1006, wasClean: false },
			});

			client.disconnect();
		} finally {
			vi.useRealTimers();
		}
	});

	it("times out stalled WS ticket requests and lets reconnectNow(true) break out of stuck connecting attempts", async () => {
		vi.useFakeTimers();
		try {
			const sockets: Array<{
				url: string;
				readyState: number;
				closedWith: Array<{ code?: number; reason?: string }>;
				emit: (event: string, payload?: unknown) => void;
			}> = [];
			class FakeSocket {
				static CONNECTING = 0;
				static OPEN = 1;
				static CLOSING = 2;
				static CLOSED = 3;
				readyState = FakeSocket.CONNECTING;
				closedWith: Array<{ code?: number; reason?: string }> = [];
				private listeners = new Map<string, Array<(ev?: unknown) => void>>();
				constructor(public url: string) {
					sockets.push(this);
				}
				addEventListener(event: string, cb: (ev?: unknown) => void) {
					const list = this.listeners.get(event) ?? [];
					list.push(cb);
					this.listeners.set(event, list);
				}
				emit(event: string, payload?: unknown) {
					for (const cb of this.listeners.get(event) ?? []) cb(payload);
				}
				send() {}
				close(code?: number, reason?: string) {
					this.readyState = FakeSocket.CLOSED;
					this.closedWith.push({ code, reason });
				}
			}
			vi.stubGlobal("WebSocket", FakeSocket);

			const ticketResolvers: Array<(ticket: string) => void> = [];
			const stateEvents: Array<{ state: RealtimeState; meta?: RealtimeStateMeta }> = [];
			const client = new RealtimeSyncClient({
				getConfig: () => ({ serverUrl: "https://sync.example.com", deviceId: "dev-1" }),
				getTicket: () =>
					new Promise<string>((resolve) => {
						ticketResolvers.push(resolve);
					}),
				getLastSeq: () => 0,
				onRemoteChange: () => {},
				onStateChange: (state, meta) => stateEvents.push({ state, meta }),
			});

			// 1. Stalled ticket request times out after CONNECT_TIMEOUT_MS (code 4002) and ignores late resolution
			client.connect();
			expect(client.getState()).toBe("connecting");
			expect(ticketResolvers).toHaveLength(1);
			await vi.advanceTimersByTimeAsync(CONNECT_TIMEOUT_MS);
			expect(stateEvents.at(-1)).toMatchObject({ state: "disconnected", meta: { code: 4002 } });
			ticketResolvers[0]?.("stale-ticket-1");
			await Promise.resolve();
			expect(sockets).toHaveLength(0);

			// 2. reconnectNow(true) breaks out of a newly stalled ticket request immediately
			await vi.advanceTimersByTimeAsync(2600);
			expect(ticketResolvers).toHaveLength(2);
			expect(client.getState()).toBe("connecting");
			client.reconnectNow(true);
			expect(ticketResolvers).toHaveLength(3);
			ticketResolvers[1]?.("stale-ticket-2");
			await Promise.resolve();
			expect(sockets).toHaveLength(0);
			ticketResolvers[2]?.("fresh-ticket-3");
			await Promise.resolve();
			expect(sockets).toHaveLength(1);
			expect(sockets[0]?.url).toContain("ticket=fresh-ticket-3");

			// 3. reconnectNow(true) also replaces a stalled CONNECTING WebSocket immediately
			const stalledSock = sockets[0]!;
			client.reconnectNow(true);
			expect(stalledSock.closedWith[0]?.code).toBe(1000);
			expect(ticketResolvers).toHaveLength(4);
			ticketResolvers[3]?.("fresh-ticket-4");
			await Promise.resolve();
			expect(sockets).toHaveLength(2);
			const activeSock = sockets[1]!;
			activeSock.readyState = FakeSocket.OPEN;
			activeSock.emit("open");
			expect(client.getState()).toBe("connected");

			client.disconnect();
		} finally {
			vi.useRealTimers();
		}
	});

	it("enforces request timeouts and supports isAborted cancellation", async () => {
		vi.useFakeTimers();
		try {
			mockRequestUrl.mockImplementation(() => new Promise<RequestUrlResponse>(() => {}));
			const client = new CloudSyncApiClient("https://sync.example.com", "secret", "dev", {
				requestTimeoutMs: 5000,
			});

			const timedOutPromise = client.checkStatus();
			const catchPromise = timedOutPromise.catch((err: unknown) => err);
			await vi.advanceTimersByTimeAsync(20_000);
			const err = await catchPromise;
			expect(err).toBeInstanceOf(Error);
			expect((err as Error).message).toMatch(/timed out/i);

			let aborted = false;
			const abortPromise = client.checkStatus({ isAborted: () => aborted });
			const abortCatch = abortPromise.catch((e: unknown) => e);
			aborted = true;
			await vi.advanceTimersByTimeAsync(400);
			const abortErr = await abortCatch;
			expect(abortErr).toBeInstanceOf(RequestAbortedError);
		} finally {
			vi.useRealTimers();
		}
	});

	it("sends X-Content-Sha256 and verifies response SHA-256 on single-shot putFile, and sanitizes syncToken", async () => {
		const payload = new TextEncoder().encode("hello integrity").buffer;
		const sha = await sha256Hex(payload);
		const client = new CloudSyncApiClient("https://sync.example.com", "  tok\r\n-123  ", "dev-1");

		mockRequestUrl.mockResolvedValueOnce(
			jsonResponse(200, {
				unchanged: false,
				file: {
					path: "Notes/a.md",
					sha256: sha,
					size: payload.byteLength,
					content_type: "text/markdown; charset=utf-8",
					version: 1,
					seq: 1,
					deleted: 0,
					updated_at: 1000,
					updated_by: "dev-1",
				},
			}),
		);
		const ok = await client.putFile("Notes/a.md", payload, 0);
		expect(ok.status).toBe("ok");
		const req = mockRequestUrl.mock.calls[0]?.[0];
		expect(req?.headers?.Authorization).toBe("Bearer tok-123");
		expect(req?.headers?.["X-Content-Sha256"]).toBe(sha);

		// Corrupted server digest is rejected
		mockRequestUrl.mockResolvedValueOnce(
			jsonResponse(200, {
				unchanged: false,
				file: {
					path: "Notes/a.md",
					sha256: "0".repeat(64),
					size: payload.byteLength,
					content_type: "text/markdown; charset=utf-8",
					version: 2,
					seq: 2,
					deleted: 0,
					updated_at: 1000,
					updated_by: "dev-1",
				},
			}),
		);
		await expect(client.putFile("Notes/a.md", payload, 1, { sha256: sha })).rejects.toThrow(
			/Upload integrity mismatch/i,
		);
	});

	it("completes end-to-end multipart upload, aborts on 409/part-failure/abort, and clamps partSize", async () => {
		const client = new CloudSyncApiClient("https://sync.example.com", "secret", "dev-1");
		const size = MULTIPART_THRESHOLD_BYTES + 2 * 1024 * 1024;
		const buf = new Uint8Array(size);
		buf[0] = 7;
		buf[size - 1] = 9;
		const sha = await sha256Hex(buf.buffer);

		// 1. Happy path: start (with 10 MB partSize) -> 2 parts -> complete
		const progress: Array<[number, number]> = [];
		mockRequestUrl
			.mockResolvedValueOnce(
				jsonResponse(200, { unchanged: false, uploadId: "up-1", partSize: DEFAULT_CHUNK_BYTES }),
			)
			.mockResolvedValueOnce(jsonResponse(200, { partNumber: 1, etag: "etag-1" }))
			.mockResolvedValueOnce(jsonResponse(200, { partNumber: 2, etag: "etag-2" }))
			.mockResolvedValueOnce(
				jsonResponse(200, {
					unchanged: false,
					file: {
						path: "Media/vid.bin",
						sha256: sha,
						size,
						content_type: "application/octet-stream",
						version: 1,
						seq: 10,
						deleted: 0,
						updated_at: 1000,
						updated_by: "dev-1",
					},
				}),
			);

		const res = await client.putFile("Media/vid.bin", buf.buffer, 0, {
			sha256: sha,
			onChunkProgress: (d, t) => progress.push([d, t]),
		});
		expect(res.status).toBe("ok");
		expect(progress).toEqual([
			[1, 2],
			[2, 2],
		]);

		// 2. 409 on /complete calls /sync/multipart/abort before returning conflict
		mockRequestUrl.mockReset();
		mockRequestUrl
			.mockResolvedValueOnce(
				jsonResponse(200, { unchanged: false, uploadId: "up-409", partSize: DEFAULT_CHUNK_BYTES }),
			)
			.mockResolvedValueOnce(jsonResponse(200, { partNumber: 1, etag: "e1" }))
			.mockResolvedValueOnce(jsonResponse(200, { partNumber: 2, etag: "e2" }))
			.mockResolvedValueOnce(jsonResponse(409, { current: null }))
			.mockResolvedValueOnce(jsonResponse(200, { ok: true }));

		const conflict = await client.putFile("Media/vid.bin", buf.buffer, 1, { sha256: sha });
		expect(conflict).toEqual({ status: "conflict", current: null });
		expect(mockRequestUrl.mock.calls.at(-1)?.[0].url).toBe(
			"https://sync.example.com/sync/multipart/abort",
		);

		// 3. Abort mid-parts calls /sync/multipart/abort and throws RequestAbortedError
		mockRequestUrl.mockReset();
		let aborted = false;
		mockRequestUrl
			.mockResolvedValueOnce(
				jsonResponse(200, { unchanged: false, uploadId: "up-abort", partSize: DEFAULT_CHUNK_BYTES }),
			)
			.mockImplementationOnce(async () => {
				aborted = true;
				return jsonResponse(200, { partNumber: 1, etag: "e1" });
			})
			.mockResolvedValueOnce(jsonResponse(200, { ok: true }));

		await expect(
			client.putFile("Media/vid.bin", buf.buffer, 0, {
				sha256: sha,
				isAborted: () => aborted,
			}),
		).rejects.toBeInstanceOf(RequestAbortedError);
		expect(mockRequestUrl.mock.calls.at(-1)?.[0].url).toBe(
			"https://sync.example.com/sync/multipart/abort",
		);

		// 4. Tiny server partSize (e.g. 1 byte) is safely clamped to >= 1 MB
		mockRequestUrl.mockReset();
		mockRequestUrl
			.mockResolvedValueOnce(jsonResponse(200, { unchanged: false, uploadId: "up-clamp", partSize: 1 }))
			.mockResolvedValueOnce(jsonResponse(500, { error: "fail" }, "fail"))
			.mockResolvedValueOnce(jsonResponse(500, { error: "fail" }, "fail"))
			.mockResolvedValueOnce(jsonResponse(500, { error: "fail" }, "fail"))
			.mockResolvedValueOnce(jsonResponse(500, { error: "fail" }, "fail"))
			.mockResolvedValueOnce(jsonResponse(200, { ok: true }));

		vi.useFakeTimers();
		try {
			const clampPromise = client
				.putFile("Media/vid.bin", buf.buffer, 0, { sha256: sha })
				.catch((e: unknown) => e);
			await vi.advanceTimersByTimeAsync(15_000);
			const clampErr = await clampPromise;
			expect(clampErr).toBeInstanceOf(Error);
			// First part body should be clamped to 1 MiB (not 1 byte)
			const partCall = mockRequestUrl.mock.calls[1]?.[0];
			expect((partCall?.body as ArrayBuffer).byteLength).toBe(1 * 1024 * 1024);
		} finally {
			vi.useRealTimers();
		}
	});

	it("handles chunked Range 206 happy path, chunk-0 200 fallback, and rejects non-206 on subsequent chunks", async () => {
		const client = new CloudSyncApiClient("https://sync.example.com", "secret", "dev-1");
		const totalSize = MULTIPART_THRESHOLD_BYTES + 1024;
		const fullBytes = new Uint8Array(totalSize);
		fullBytes.fill(42);
		const sha = await sha256Hex(fullBytes.buffer);

		// 1. Happy 206 multi-chunk download with onChunkProgress
		const chunksSeen: Array<[number, number]> = [];
		mockRequestUrl
			.mockResolvedValueOnce({
				status: 206,
				headers: { "X-Vault-Version": "3", "X-Vault-Sha256": sha },
				arrayBuffer: fullBytes.slice(0, DEFAULT_CHUNK_BYTES).buffer,
				json: null,
				text: "",
			})
			.mockResolvedValueOnce({
				status: 206,
				headers: { "X-Vault-Version": "3", "X-Vault-Sha256": sha },
				arrayBuffer: fullBytes.slice(DEFAULT_CHUNK_BYTES).buffer,
				json: null,
				text: "",
			});

		const downloaded = await client.downloadFile("Media/ok.bin", {
			expectedSize: totalSize,
			expectedSha256: sha,
			onChunkProgress: (d, t) => chunksSeen.push([d, t]),
		});
		expect(downloaded.byteLength).toBe(totalSize);
		expect(chunksSeen).toEqual([
			[1, 2],
			[2, 2],
		]);

		// 2. Chunk-0 status 200 full-body fallback
		mockRequestUrl.mockResolvedValueOnce({
			status: 200,
			headers: { "X-Vault-Sha256": sha },
			arrayBuffer: fullBytes.buffer,
			json: null,
			text: "",
		});
		const fallback = await client.downloadFile("Media/ok.bin", {
			expectedSize: totalSize,
			expectedSha256: sha,
		});
		expect(fallback.byteLength).toBe(totalSize);

		// 3. Non-206 (e.g. 200) on chunk 1 is rejected cleanly
		mockRequestUrl
			.mockResolvedValueOnce({
				status: 206,
				headers: { "X-Vault-Version": "3", "X-Vault-Sha256": sha },
				arrayBuffer: fullBytes.slice(0, DEFAULT_CHUNK_BYTES).buffer,
				json: null,
				text: "",
			})
			.mockResolvedValueOnce({
				status: 200,
				headers: { "X-Vault-Version": "3", "X-Vault-Sha256": sha },
				arrayBuffer: fullBytes.slice(DEFAULT_CHUNK_BYTES).buffer,
				json: null,
				text: "",
			});
		await expect(
			client.downloadFile("Media/ok.bin", { expectedSize: totalSize, expectedSha256: sha }),
		).rejects.toThrow(/Chunk download failed \(200\)/);
	});

	it("handles safeParseJson on HTML responses, 429 Retry-After, and covers remaining API methods", async () => {
		const client = new CloudSyncApiClient("https://sync.example.com", "secret", "dev-1");

		// Captive portal HTML with status 200 yields a descriptive error rather than raw SyntaxError
		mockRequestUrl.mockResolvedValueOnce({
			status: 200,
			headers: { "content-type": "text/html" },
			arrayBuffer: new ArrayBuffer(0),
			get json(): unknown {
				throw new SyntaxError("Unexpected token '<'");
			},
			text: "<html>Captive Portal</html>",
		});
		await expect(client.checkStatus()).rejects.toThrow(/Invalid JSON response/i);

		// 429 honors Retry-After header and retries
		mockRequestUrl.mockClear();
		vi.useFakeTimers();
		try {
			mockRequestUrl
				.mockResolvedValueOnce({
					status: 429,
					headers: { "Retry-After": "2" },
					arrayBuffer: new ArrayBuffer(0),
					json: { error: "rate limited" },
					text: "rate limited",
				})
				.mockResolvedValueOnce(jsonResponse(200, { latestSeq: 5, hasMore: false, changes: [] }));
			const changesPromise = client.getChanges(0);
			await vi.advanceTimersByTimeAsync(1500);
			expect(mockRequestUrl).toHaveBeenCalledTimes(1);
			await vi.advanceTimersByTimeAsync(600);
			const changes = await changesPromise;
			expect(changes).toEqual({ latestSeq: 5, hasMore: false, changes: [] });
		} finally {
			vi.useRealTimers();
		}

		// deleteFile, moveFile, listRevisions, getRevisionText (200 & 404), restoreRevision, issueWsTicket, getR2Usage
		const sampleMeta = {
			path: "Notes/x.md",
			sha256: "a".repeat(64),
			size: 5,
			content_type: "text/markdown",
			version: 2,
			seq: 9,
			deleted: 0,
			updated_at: 1000,
			updated_by: "dev-1",
		};
		mockRequestUrl
			.mockResolvedValueOnce(jsonResponse(200, { file: sampleMeta, alreadyDeleted: false }))
			.mockResolvedValueOnce(jsonResponse(409, { current: sampleMeta }))
			.mockResolvedValueOnce(jsonResponse(200, { from: sampleMeta, to: sampleMeta }))
			.mockResolvedValueOnce(jsonResponse(200, { revisions: [{ id: 1, path: "Notes/x.md", version: 1, sha256: "a".repeat(64), size: 5, reason: "put", created_at: 100, created_by: "dev-1" }] }))
			.mockResolvedValueOnce({ status: 404, headers: {}, arrayBuffer: new ArrayBuffer(0), json: null, text: "not found" })
			.mockResolvedValueOnce({ status: 200, headers: {}, arrayBuffer: new ArrayBuffer(0), json: null, text: "# Rev 1" })
			.mockResolvedValueOnce(jsonResponse(200, { file: sampleMeta }))
			.mockResolvedValueOnce(jsonResponse(200, { ticket: "ws-tkt-1" }))
			.mockResolvedValueOnce(jsonResponse(200, { source: "d1-estimate", usedBytes: 100, freeQuotaBytes: 1000, usedPercent: 10, objectCount: 1, publishedBytes: 0, uploadedBytes: 100, filesBytes: 100, revisionsBytes: 0, cached: true, checkedAt: 1000 }));

		expect((await client.deleteFile("Notes/x.md", 1)).status).toBe("ok");
		expect((await client.deleteFile("Notes/x.md", 1)).status).toBe("conflict");
		expect((await client.moveFile("Notes/a.md", "Notes/x.md", 1)).status).toBe("ok");
		expect(await client.listRevisions("Notes/x.md")).toHaveLength(1);
		expect(await client.getRevisionText("Notes/x.md", 1)).toBeNull();
		expect(await client.getRevisionText("Notes/x.md", 2)).toBe("# Rev 1");
		expect((await client.restoreRevision("Notes/x.md", 1)).version).toBe(2);
		expect(await client.issueWsTicket()).toBe("ws-tkt-1");
		expect((await client.getR2Usage()).usedPercent).toBe(10);
	});

	it("RealtimeSyncClient forces reconnect on OPEN socket, preserves coalesced events across close, filters echo/old seq, and stops on 401/403", async () => {
		vi.useFakeTimers();
		try {
			const sockets: FakeWs[] = [];
			class FakeWs {
				static CONNECTING = 0;
				static OPEN = 1;
				static CLOSING = 2;
				static CLOSED = 3;
				readyState = FakeWs.CONNECTING;
				sent: string[] = [];
				closedWith: Array<{ code?: number; reason?: string }> = [];
				private listeners = new Map<string, Array<(ev?: unknown) => void>>();
				constructor(public url: string) {
					sockets.push(this);
				}
				addEventListener(event: string, cb: (ev?: unknown) => void) {
					const list = this.listeners.get(event) ?? [];
					list.push(cb);
					this.listeners.set(event, list);
				}
				emit(event: string, payload?: unknown) {
					for (const cb of this.listeners.get(event) ?? []) cb(payload);
				}
				send(data: string) {
					this.sent.push(data);
				}
				close(code?: number, reason?: string) {
					this.readyState = FakeWs.CLOSED;
					this.closedWith.push({ code, reason });
				}
			}
			vi.stubGlobal("WebSocket", FakeWs);

			let lastSeq = 10;
			const events: RealtimeRemoteEvent[] = [];
			let ticketCount = 0;
			let failNextTicketWith: Error | null = null;
			const client = new RealtimeSyncClient({
				getConfig: () => ({ serverUrl: "https://sync.example.com", deviceId: "dev-self" }),
				getTicket: async () => {
					if (failNextTicketWith) {
						const err = failNextTicketWith;
						failNextTicketWith = null;
						throw err;
					}
					return `tkt-${++ticketCount}`;
				},
				getLastSeq: () => lastSeq,
				onRemoteChange: (ev) => events.push(ev),
			});

			// Connect and open socket 1
			client.connect();
			await Promise.resolve();
			await Promise.resolve();
			const sock1 = sockets[0]!;
			sock1.readyState = FakeWs.OPEN;
			sock1.emit("open");

			// Self-actor echo & old seq <= 10 are ignored
			sock1.emit("message", {
				data: JSON.stringify({ type: "sync", seq: 15, path: "a.md", action: "put", actor: "dev-self" }),
			});
			sock1.emit("message", {
				data: JSON.stringify({ type: "sync", seq: 10, path: "b.md", action: "put", actor: "other" }),
			});
			await vi.advanceTimersByTimeAsync(100);
			expect(events).toEqual([]);

			// Coalescing keeps highest seq and SURVIVES socket close within 60ms
			sock1.emit("message", {
				data: JSON.stringify({ type: "sync", seq: 12, path: "c.md", action: "put", actor: "other" }),
			});
			sock1.emit("message", {
				data: JSON.stringify({ type: "sync", seq: 11, path: "old.md", action: "put", actor: "other" }),
			});
			sock1.emit("close", { code: 1006, wasClean: false });
			await vi.advanceTimersByTimeAsync(80);
			expect(events).toEqual([{ seq: 12, path: "c.md", action: "put", actor: "other" }]);

			// Reconnect opens socket 2; reconnectNow(true) MUST tear down OPEN socket 2 immediately
			await vi.advanceTimersByTimeAsync(2600);
			await Promise.resolve();
			const sock2 = sockets[1]!;
			sock2.readyState = FakeWs.OPEN;
			sock2.emit("open");
			client.reconnectNow(true);
			expect(sock2.closedWith[0]?.code).toBe(1000);
			await Promise.resolve();
			await Promise.resolve();
			expect(sockets).toHaveLength(3);

			// Permanent 401 ticket error stops automatic reconnect loop
			const sock3 = sockets[2]!;
			sock3.readyState = FakeWs.OPEN;
			sock3.emit("open");
			failNextTicketWith = new ApiHttpError(401, "Issue WS ticket failed (401): Unauthorized");
			sock3.emit("close", { code: 1006, wasClean: false });
			await vi.advanceTimersByTimeAsync(2600);
			await Promise.resolve();
			await Promise.resolve();
			expect(client.getState()).toBe("disconnected");
			const countAfter401 = ticketCount;
			await vi.advanceTimersByTimeAsync(60_000);
			expect(ticketCount).toBe(countAfter401);

			// Passive reconnectNow(false) stays stopped after auth rejection, while reconnectNow(true) revives it
			client.reconnectNow(false);
			await Promise.resolve();
			expect(ticketCount).toBe(countAfter401);

			client.reconnectNow(true);
			await Promise.resolve();
			await Promise.resolve();
			expect(ticketCount).toBe(countAfter401 + 1);
			const sock4 = sockets[3]!;
			sock4.readyState = FakeWs.OPEN;
			sock4.emit("open");
			expect(client.getState()).toBe("connected");

			// disconnect() clears any queued coalesced event and is NOT revived by reconnectNow(true)
			events.length = 0;
			sock4.emit("message", {
				data: JSON.stringify({ type: "sync", seq: 20, path: "d.md", action: "put", actor: "other" }),
			});
			client.disconnect();
			await vi.advanceTimersByTimeAsync(100);
			expect(events).toEqual([]);
			const countAfterDisconnect = ticketCount;
			client.reconnectNow(true);
			await Promise.resolve();
			expect(ticketCount).toBe(countAfterDisconnect);
		} finally {
			vi.useRealTimers();
		}
	});
});
