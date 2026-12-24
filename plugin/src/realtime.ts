import { sanitizeDeviceId, toWebSocketBaseUrl } from "./format";
import { tr } from "./i18n";

export type RealtimeState = "disconnected" | "connecting" | "connected";

export interface RealtimeStateMeta {
	code?: number;
	wasClean?: boolean;
	reconnected?: boolean;
	reason?: string;
}

export interface RealtimeRemoteEvent {
	seq: number;
	path: string;
	action: string;
	actor: string;
}

export const HEARTBEAT_INTERVAL_MS = 25_000;
export const PONG_TIMEOUT_MS = 10_000;
export const CONNECT_TIMEOUT_MS = 15_000;
const INITIAL_RECONNECT_MS = 2000;
const MAX_RECONNECT_MS = 30_000;
const EVENT_COALESCE_MS = 60;

type TimerHandle = number;
type IntervalHandle = number;

function getAuthFailureStatus(err: unknown): number | null {
	if (err && typeof err === "object" && "status" in err) {
		const status = (err as { status?: unknown }).status;
		if (status === 401 || status === 403) {
			return status;
		}
	}
	const msg = err instanceof Error ? err.message : String(err);
	const match = /\((401|403)\)/.exec(msg);
	if (match?.[1]) {
		return Number(match[1]);
	}
	return null;
}

function isAuthRejectedCloseCode(code?: number): boolean {
	return code === 1008 || code === 4003 || code === 4401 || code === 4403;
}

export class RealtimeSyncClient {
	private ws: WebSocket | null = null;
	private state: RealtimeState = "disconnected";
	private manualStopped = true;
	private authStopped = false;
	private hasConnectedOnce = false;
	private backoffMs = INITIAL_RECONNECT_MS;
	private connectSeq = 0;
	private connectingPromise = false;
	private heartbeatTimer: IntervalHandle | null = null;
	private connectTimer: TimerHandle | null = null;
	private pongTimer: TimerHandle | null = null;
	private reconnectTimer: TimerHandle | null = null;
	private coalesceTimer: TimerHandle | null = null;
	private pendingEvent: RealtimeRemoteEvent | null = null;

	constructor(
		private readonly options: {
			getConfig: () => { serverUrl: string; deviceId: string } | null;
			getTicket: () => Promise<string>;
			getLastSeq: () => number;
			onRemoteChange: (event: RealtimeRemoteEvent) => void;
			onStateChange?: (state: RealtimeState, meta?: RealtimeStateMeta) => void;
			onLog?: (msg: string, level?: "info" | "warn" | "error") => void;
		},
	) {}

	getState(): RealtimeState {
		return this.state;
	}

	private isStopped(): boolean {
		return this.manualStopped || this.authStopped;
	}

	private setState(next: RealtimeState, meta?: RealtimeStateMeta): void {
		if (this.state === next) return;
		this.state = next;
		this.options.onStateChange?.(next, meta);
	}

	private clearPongTimer(): void {
		if (this.pongTimer !== null) {
			window.clearTimeout(this.pongTimer);
			this.pongTimer = null;
		}
	}

	private clearConnectTimer(): void {
		if (this.connectTimer !== null) {
			window.clearTimeout(this.connectTimer);
			this.connectTimer = null;
		}
	}

	private clearConnectionTimers(): void {
		if (this.heartbeatTimer !== null) {
			window.clearInterval(this.heartbeatTimer);
			this.heartbeatTimer = null;
		}
		this.clearConnectTimer();
		this.clearPongTimer();
		if (this.reconnectTimer !== null) {
			window.clearTimeout(this.reconnectTimer);
			this.reconnectTimer = null;
		}
	}

	private clearCoalesceTimer(): void {
		if (this.coalesceTimer !== null) {
			window.clearTimeout(this.coalesceTimer);
			this.coalesceTimer = null;
		}
		this.pendingEvent = null;
	}

	private forceCloseAndReconnect(socket: WebSocket, code: number, reason: string): void {
		if (this.ws !== socket) return;
		this.ws = null;
		this.clearConnectionTimers();
		try {
			socket.close(code, reason);
		} catch {
			// Ignore close error on broken socket
		}
		this.setState("disconnected", { code, wasClean: false, reason });
		if (!this.isStopped()) {
			this.scheduleReconnect();
		}
	}

	private sendPing(socket: WebSocket): boolean {
		if (this.ws !== socket || socket.readyState !== WebSocket.OPEN) {
			return false;
		}
		try {
			socket.send("ping");
		} catch {
			this.forceCloseAndReconnect(socket, 4000, "Ping send failed");
			return false;
		}
		if (this.pongTimer === null) {
			this.pongTimer = window.setTimeout(() => {
				this.pongTimer = null;
				if (this.ws !== socket || this.isStopped()) return;
				this.forceCloseAndReconnect(socket, 4000, "Pong timeout");
			}, PONG_TIMEOUT_MS);
		}
		return true;
	}

	connect(): void {
		this.manualStopped = false;
		this.authStopped = false;
		if (
			this.connectingPromise ||
			(this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING))
		) {
			return;
		}
		const cfg = this.options.getConfig();
		if (!cfg) {
			this.disconnect();
			return;
		}
		try {
			toWebSocketBaseUrl(cfg.serverUrl);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			this.options.onLog?.(
				tr(`已阻止实时 WebSocket 连接：${msg}`, `Realtime WebSocket blocked: ${msg}`),
				"warn",
			);
			this.disconnect();
			return;
		}

		const attemptSeq = ++this.connectSeq;
		this.clearConnectionTimers();
		this.setState("connecting");
		this.connectingPromise = true;
		this.connectTimer = window.setTimeout(() => {
			this.connectTimer = null;
			if (this.isStopped() || attemptSeq !== this.connectSeq || !this.connectingPromise) return;
			this.connectSeq++;
			this.connectingPromise = false;
			this.options.onLog?.(
				tr(
					"[实时通道] 获取 WebSocket 票据超时，正在重连...",
					"[Realtime] WebSocket ticket request timed out; reconnecting...",
				),
				"warn",
			);
			this.setState("disconnected", { code: 4002, wasClean: false, reason: "Ticket timeout" });
			this.scheduleReconnect();
		}, CONNECT_TIMEOUT_MS);

		void this.openWithTicket(attemptSeq, cfg);
	}

	private async openWithTicket(
		attemptSeq: number,
		cfg: { serverUrl: string; deviceId: string },
	): Promise<void> {
		let ticket: string;
		try {
			ticket = await this.options.getTicket();
		} catch (err) {
			if (attemptSeq !== this.connectSeq) return;
			this.clearConnectTimer();
			this.connectingPromise = false;
			if (this.isStopped()) return;
			const msg = err instanceof Error ? err.message : String(err);
			const authStatus = getAuthFailureStatus(err);
			if (authStatus !== null) {
				this.authStopped = true;
				this.options.onLog?.(
					tr(
						`实时通道鉴权失败 (${authStatus})，已停止自动重连，请检查同步密钥：${msg}`,
						`Realtime authentication failed (${authStatus}); stopped reconnecting. Check your sync token: ${msg}`,
					),
					"error",
				);
				this.setState("disconnected", { code: authStatus, wasClean: false, reason: msg });
				return;
			}
			this.options.onLog?.(
				tr(`获取实时 WS 票据失败：${msg}`, `Realtime WS ticket error: ${msg}`),
				"warn",
			);
			this.setState("disconnected", { reason: msg });
			this.scheduleReconnect();
			return;
		}

		if (attemptSeq !== this.connectSeq) return;
		this.clearConnectTimer();
		this.connectingPromise = false;
		if (this.isStopped()) return;

		const latestCfg = this.options.getConfig() ?? cfg;
		let wsBase: string;
		try {
			wsBase = toWebSocketBaseUrl(latestCfg.serverUrl);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			this.options.onLog?.(
				tr(`已阻止实时 WebSocket 连接：${msg}`, `Realtime WebSocket blocked: ${msg}`),
				"warn",
			);
			this.disconnect();
			return;
		}
		const safeDeviceId = sanitizeDeviceId(latestCfg.deviceId);
		const wsUrl = `${wsBase}/sync/ws?ticket=${encodeURIComponent(ticket)}&deviceId=${encodeURIComponent(safeDeviceId)}`;

		let socket: WebSocket;
		try {
			socket = new WebSocket(wsUrl);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			this.options.onLog?.(
				tr(`实时 WebSocket 初始化失败：${msg}`, `Realtime WebSocket init error: ${msg}`),
				"warn",
			);
			this.setState("disconnected");
			this.scheduleReconnect();
			return;
		}

		this.ws = socket;
		this.connectTimer = window.setTimeout(() => {
			this.connectTimer = null;
			if (this.ws !== socket || this.isStopped()) return;
			if (socket.readyState === WebSocket.CONNECTING) {
				this.options.onLog?.(
					tr(
						"[实时通道] WebSocket 连接握手超时，正在重连...",
						"[Realtime] WebSocket connect handshake timed out; reconnecting...",
					),
					"warn",
				);
				this.forceCloseAndReconnect(socket, 4001, "Connect timeout");
			}
		}, CONNECT_TIMEOUT_MS);

		socket.addEventListener("open", () => {
			if (this.ws !== socket || this.isStopped()) {
				socket.close();
				return;
			}
			this.clearConnectTimer();
			const reconnected = this.hasConnectedOnce;
			this.hasConnectedOnce = true;
			this.backoffMs = INITIAL_RECONNECT_MS;
			this.setState("connected", { reconnected });
			this.heartbeatTimer = window.setInterval(() => {
				if (this.ws === socket && !this.isStopped()) {
					this.sendPing(socket);
				}
			}, HEARTBEAT_INTERVAL_MS);
		});

		socket.addEventListener("message", (ev) => {
			if (this.ws !== socket) return;
			this.clearPongTimer();
			if (typeof ev.data !== "string" || ev.data === "pong") return;
			try {
				const parsed = JSON.parse(ev.data) as {
					type?: string;
					seq?: number;
					path?: string;
					action?: string;
					actor?: string;
				};
				if (parsed.type !== "sync" || typeof parsed.seq !== "number") return;
				const currentCfg = this.options.getConfig();
				if (currentCfg && parsed.actor === sanitizeDeviceId(currentCfg.deviceId)) return;
				if (parsed.seq <= this.options.getLastSeq()) return;

				if (!this.pendingEvent || parsed.seq >= this.pendingEvent.seq) {
					this.pendingEvent = {
						seq: parsed.seq,
						path: parsed.path ?? "",
						action: parsed.action ?? "put",
						actor: parsed.actor ?? "remote",
					};
				}
				if (this.coalesceTimer !== null) {
					window.clearTimeout(this.coalesceTimer);
				}
				this.coalesceTimer = window.setTimeout(() => {
					this.coalesceTimer = null;
					const latest = this.pendingEvent;
					this.pendingEvent = null;
					if (latest && !this.isStopped() && latest.seq > this.options.getLastSeq()) {
						this.options.onRemoteChange(latest);
					}
				}, EVENT_COALESCE_MS);
			} catch {
				// Ignore non-JSON control messages
			}
		});

		socket.addEventListener("close", (ev) => {
			if (this.ws !== socket) return;
			this.ws = null;
			this.clearConnectionTimers();
			const code = typeof ev.code === "number" ? ev.code : undefined;
			const wasClean = typeof ev.wasClean === "boolean" ? ev.wasClean : undefined;
			const reason = typeof ev.reason === "string" && ev.reason ? ev.reason : undefined;
			if (isAuthRejectedCloseCode(code)) {
				this.authStopped = true;
				this.options.onLog?.(
					tr(
						`实时通道被服务端拒绝 (${code})，已停止自动重连。`,
						`Realtime connection rejected by server (${code}); stopped reconnecting.`,
					),
					"error",
				);
			}
			this.setState("disconnected", { code, wasClean, reason });
			if (!this.isStopped()) {
				this.scheduleReconnect();
			}
		});

		socket.addEventListener("error", () => {
			// Close event always follows error and carries the close code; avoid swallowing it here.
		});
	}

	private scheduleReconnect(): void {
		if (this.isStopped() || this.reconnectTimer !== null) return;
		const baseDelay = this.backoffMs;
		this.backoffMs = Math.min(MAX_RECONNECT_MS, this.backoffMs * 2);
		const jitteredDelay = Math.max(250, Math.round(baseDelay * (0.75 + Math.random() * 0.5)));
		this.reconnectTimer = window.setTimeout(() => {
			this.reconnectTimer = null;
			if (!this.isStopped()) {
				this.connect();
			}
		}, jitteredDelay);
	}

	reconnectNow(force = false): void {
		if (this.manualStopped) return;
		if (this.authStopped) {
			if (!force) return;
			this.authStopped = false;
		}
		this.backoffMs = INITIAL_RECONNECT_MS;
		if (!force && this.ws && this.ws.readyState === WebSocket.OPEN) {
			if (this.sendPing(this.ws)) {
				return;
			}
		}
		if (this.reconnectTimer !== null) {
			window.clearTimeout(this.reconnectTimer);
			this.reconnectTimer = null;
		}
		if (force) {
			this.connectSeq++;
			this.connectingPromise = false;
			if (this.ws) {
				const staleSocket = this.ws;
				this.ws = null;
				try {
					staleSocket.close(1000, "Reconnect requested");
				} catch {
					// Ignore close error on stale socket
				}
			}
			this.clearConnectionTimers();
			this.connect();
			return;
		}
		if (
			!this.connectingPromise &&
			(!this.ws || this.ws.readyState === WebSocket.CLOSED || this.ws.readyState === WebSocket.CLOSING)
		) {
			this.ws = null;
			this.clearConnectionTimers();
			this.connect();
		}
	}

	disconnect(): void {
		this.manualStopped = true;
		this.authStopped = false;
		this.hasConnectedOnce = false;
		this.connectSeq++;
		this.connectingPromise = false;
		this.clearCoalesceTimer();
		this.clearConnectionTimers();
		if (this.ws) {
			const socket = this.ws;
			this.ws = null;
			try {
				socket.close(1000, "Client disconnected");
			} catch {
				// Already closed
			}
		}
		this.setState("disconnected");
	}
}
