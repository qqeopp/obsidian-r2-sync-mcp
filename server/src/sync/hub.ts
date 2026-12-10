import { DurableObject } from "cloudflare:workers";
import { sha256Hex } from "../auth/crypto.ts";
import { sanitizeDeviceId } from "../vault/types.ts";

export interface SyncBroadcastEvent {
	type: "sync";
	seq: number;
	path: string;
	action: "put" | "delete" | "move" | "restore";
	actor: string;
	timestamp: number;
}

interface SocketAttachment {
	deviceId: string;
	connectedAt: number;
}

const WS_TICKET_TTL_MS = 30_000;

/**
 * Lightweight Hibernatable WebSocket hub for instant multi-device sync notifications.
 * Stores no vault files — only relays { seq, path, action, actor } signals so
 * connected Obsidian clients pull incremental deltas immediately instead of waiting for polling.
 */
export class SyncHub extends DurableObject<Env> {
	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		// Edge handles "ping" -> "pong" heartbeats without waking up the Durable Object.
		this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
		this.ctx.storage.sql.exec(
			`CREATE TABLE IF NOT EXISTS ws_tickets (
				hash TEXT PRIMARY KEY,
				device_id TEXT NOT NULL,
				expires_at INTEGER NOT NULL
			)`,
		);
	}

	async issueTicket(deviceId: string): Promise<{ ticket: string; expiresInSeconds: number }> {
		const now = Date.now();
		this.ctx.storage.sql.exec(`DELETE FROM ws_tickets WHERE expires_at <= ?`, now);

		const bytes = new Uint8Array(24);
		crypto.getRandomValues(bytes);
		const ticket = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
		const hash = await sha256Hex(ticket);

		this.ctx.storage.sql.exec(
			`INSERT OR REPLACE INTO ws_tickets (hash, device_id, expires_at) VALUES (?, ?, ?)`,
			hash,
			sanitizeDeviceId(deviceId),
			now + WS_TICKET_TTL_MS,
		);
		return { ticket, expiresInSeconds: Math.floor(WS_TICKET_TTL_MS / 1000) };
	}

	async consumeTicket(rawTicket: string): Promise<{ valid: boolean; deviceId?: string }> {
		if (!rawTicket) return { valid: false };
		const hash = await sha256Hex(rawTicket);
		const rows = [
			...this.ctx.storage.sql.exec<{ device_id: string; expires_at: number }>(
				`DELETE FROM ws_tickets WHERE hash = ? RETURNING device_id, expires_at`,
				hash,
			),
		];
		const entry = rows[0];
		if (!entry || entry.expires_at <= Date.now()) {
			return { valid: false };
		}
		return { valid: true, deviceId: entry.device_id };
	}

	async fetch(request: Request): Promise<Response> {
		const upgrade = request.headers.get("Upgrade");
		if (!upgrade || upgrade.toLowerCase() !== "websocket") {
			return new Response("Expected Upgrade: websocket", { status: 426 });
		}

		const url = new URL(request.url);
		const deviceId = sanitizeDeviceId(url.searchParams.get("deviceId"));

		const pair = new WebSocketPair();
		const [client, server] = Object.values(pair);

		this.ctx.acceptWebSocket(server);
		const attachment: SocketAttachment = { deviceId, connectedAt: Date.now() };
		server.serializeAttachment(attachment);

		return new Response(null, {
			status: 101,
			webSocket: client,
		});
	}

	async broadcast(event: SyncBroadcastEvent): Promise<number> {
		const payload = JSON.stringify(event);
		let sent = 0;
		for (const ws of this.ctx.getWebSockets()) {
			try {
				const attachment = ws.deserializeAttachment() as SocketAttachment | null;
				// Skip echoing back to the originating device; MCP edits ("mcp:...") notify every client.
				if (attachment?.deviceId && attachment.deviceId === event.actor) {
					continue;
				}
				ws.send(payload);
				sent++;
			} catch {
				try {
					ws.close(1011, "Broadcast send failed");
				} catch {
					// Ignore close error on broken socket
				}
			}
		}
		return sent;
	}

	async getConnectedCount(): Promise<number> {
		return this.ctx.getWebSockets().length;
	}

	webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
		if (typeof message !== "string") return;
		if (message === "ping") {
			ws.send("pong");
			return;
		}
		try {
			const parsed = JSON.parse(message) as { type?: string };
			if (parsed?.type === "ping") {
				ws.send(JSON.stringify({ type: "pong", ts: Date.now() }));
			}
		} catch {
			// Ignore malformed client payloads
		}
	}

	webSocketClose(ws: WebSocket, code: number, reason: string, _wasClean: boolean): void {
		// RFC 6455 forbids passing pseudo-codes 1005/1006/1015 to ws.close().
		const safeCode =
			code === 1005 || code === 1006 || code === 1015 || code < 1000 || code > 4999 ? 1000 : code;
		try {
			ws.close(safeCode, reason);
		} catch {
			// Already closed
		}
	}

	webSocketError(ws: WebSocket): void {
		try {
			ws.close(1011, "WebSocket error");
		} catch {
			// Already closed
		}
	}
}
