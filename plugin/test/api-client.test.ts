import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RequestUrlParam, RequestUrlResponse } from "obsidian";

const { mockRequestUrl } = vi.hoisted(() => ({
	mockRequestUrl: vi.fn<(param: RequestUrlParam) => Promise<RequestUrlResponse>>(),
}));

vi.mock("obsidian", () => ({
	requestUrl: mockRequestUrl,
}));

import { CloudSyncApiClient } from "../src/api-client";
import { RealtimeSyncClient } from "../src/realtime";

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
});
