import { DurableObject } from "cloudflare:workers";
import { sha256Hex } from "../auth/crypto.ts";
import { sanitizeDeviceId } from "../vault/types.ts";

export const SYNC_HUB_NAME = "default-vault";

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
const MAX_TICKETS_PER_DEVICE = 10;
const MAX_GLOBAL_TICKETS = 500;
const MAX_SOCKETS_PER_DEVICE = 5;
const MAX_WS_MESSAGE_CHARS = 256;
const MAX_WS_CLOSE_REASON_BYTES = 123;

const textEncoder = new TextEncoder();

function truncateUtf8Bytes(input: string, maxBytes: number): string {
	if (!input) return "";
	if (textEncoder.encode(input).byteLength <= maxBytes) return input;
	let bytes = 0;
	let out = "";
	for (const ch of input) {
		const len = textEncoder.encode(ch).byteLength;
		if (bytes + len > maxBytes) break;
		out += ch;
		bytes += len;
	}
	return out;
}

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
		this.ctx.storage.sql.exec(
			`CREATE INDEX IF NOT EXISTS idx_ws_tickets_expires ON ws_tickets (expires_at)`,
		);
		this.ctx.storage.sql.exec(
			`CREATE INDEX IF NOT EXISTS idx_ws_tickets_device ON ws_tickets (device_id, expires_at)`,
		);
	}

	async issueTicket(deviceId: string): Promise<{ ticket: string; expiresInSeconds: number }> {
		const now = Date.now();
		const safeDeviceId = sanitizeDeviceId(deviceId);
		this.ctx.storage.sql.exec(`DELETE FROM ws_tickets WHERE expires_at <= ?`, now);

		// Keep per-device active ticket count bounded to avoid reconnect storms bloating DO SQLite.
		this.ctx.storage.sql.exec(
			`DELETE FROM ws_tickets
			 WHERE hash IN (
			   SELECT hash FROM ws_tickets
			   WHERE device_id = ?
			   ORDER BY expires_at DESC
			   LIMIT -1 OFFSET ?
			 )`,
			safeDeviceId,
			MAX_TICKETS_PER_DEVICE - 1,
		);
		this.ctx.storage.sql.exec(
			`DELETE FROM ws_tickets
			 WHERE hash IN (
			   SELECT hash FROM ws_tickets
			   ORDER BY expires_at DESC
			   LIMIT -1 OFFSET ?
			 )`,
			MAX_GLOBAL_TICKETS - 1,
		);

		const bytes = new Uint8Array(24);
		crypto.getRandomValues(bytes);
		const ticket = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
		const hash = await sha256Hex(ticket);

		this.ctx.storage.sql.exec(
			`INSERT OR REPLACE INTO ws_tickets (hash, device_id, expires_at) VALUES (?, ?, ?)`,
			hash,
			safeDeviceId,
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

		// Evict oldest zombie sockets if the same device accumulates > MAX_SOCKETS_PER_DEVICE.
		const sameDeviceSockets: Array<{ ws: WebSocket; connectedAt: number }> = [];
		for (const existingWs of this.ctx.getWebSockets()) {
			try {
				const att = existingWs.deserializeAttachment() as SocketAttachment | null;
				if (att?.deviceId === deviceId) {
					sameDeviceSockets.push({ ws: existingWs, connectedAt: att.connectedAt ?? 0 });
				}
			} catch {
				// Ignore unreadable attachment
			}
		}
		if (sameDeviceSockets.length >= MAX_SOCKETS_PER_DEVICE) {
			sameDeviceSockets.sort((a, b) => a.connectedAt - b.connectedAt);
			const excess = sameDeviceSockets.length - MAX_SOCKETS_PER_DEVICE + 1;
			for (let i = 0; i < excess; i++) {
				try {
					sameDeviceSockets[i].ws.close(1000, "Superseded by newer connection");
				} catch {
					// Ignore close error on stale socket
				}
			}
		}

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
		if (typeof message !== "string" || message.length > MAX_WS_MESSAGE_CHARS) return;
		const safeSend = (payload: string) => {
			try {
				ws.send(payload);
			} catch {
				try {
					ws.close(1011, "Send failed");
				} catch {
					// Already closed
				}
			}
		};
		if (message === "ping") {
			safeSend("pong");
			return;
		}
		try {
			const parsed = JSON.parse(message) as { type?: string };
			if (parsed?.type === "ping") {
				safeSend(JSON.stringify({ type: "pong", ts: Date.now() }));
			}
		} catch {
			// Ignore malformed client payloads
		}
	}

	webSocketClose(ws: WebSocket, code: number, reason: string, _wasClean: boolean): void {
		// RFC 6455 / WebSocket.close() only accepts 1000 or 3000..4999 and reasons <= 123 UTF-8 bytes.
		const validCode = code === 1000 || (code >= 3000 && code <= 4999);
		const safeCode = validCode ? code : 1000;
		const safeReason = validCode ? truncateUtf8Bytes(reason || "", MAX_WS_CLOSE_REASON_BYTES) : "";
		try {
			ws.close(safeCode, safeReason);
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
