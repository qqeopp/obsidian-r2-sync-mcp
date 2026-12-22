import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RequestUrlParam, RequestUrlResponse } from "obsidian";

const { mockRequestUrl } = vi.hoisted(() => ({
	mockRequestUrl: vi.fn<(param: RequestUrlParam) => Promise<RequestUrlResponse>>(),
}));

vi.mock("obsidian", () => ({
	requestUrl: mockRequestUrl,
}));

import {
	CloudSyncApiClient,
	MULTIPART_THRESHOLD_BYTES,
	QuotaExceededApiError,
} from "../src/api-client";
import {
	CONNECT_TIMEOUT_MS,
	HEARTBEAT_INTERVAL_MS,
	PONG_TIMEOUT_MS,
	RealtimeSyncClient,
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
			await vi.advanceTimersByTimeAsync(2000);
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
			await vi.advanceTimersByTimeAsync(2000);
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
			await vi.advanceTimersByTimeAsync(2000);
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
});
