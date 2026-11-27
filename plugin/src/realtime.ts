import { sanitizeDeviceId, toWebSocketBaseUrl } from "./format";

export type RealtimeState = "disconnected" | "connecting" | "connected";

export interface RealtimeRemoteEvent {
	seq: number;
	path: string;
	action: string;
	actor: string;
}

const HEARTBEAT_INTERVAL_MS = 45_000;
const INITIAL_RECONNECT_MS = 2000;
const MAX_RECONNECT_MS = 30_000;
const EVENT_COALESCE_MS = 60;

export class RealtimeSyncClient {
	private ws: WebSocket | null = null;
	private state: RealtimeState = "disconnected";
	private stopped = true;
	private backoffMs = INITIAL_RECONNECT_MS;
	private connectSeq = 0;
	private connectingPromise = false;
	private heartbeatTimer: number | null = null;
	private reconnectTimer: number | null = null;
	private coalesceTimer: number | null = null;
	private pendingEvent: RealtimeRemoteEvent | null = null;

	constructor(
		private readonly options: {
			getConfig: () => { serverUrl: string; deviceId: string } | null;
			getTicket: () => Promise<string>;
			getLastSeq: () => number;
			onRemoteChange: (event: RealtimeRemoteEvent) => void;
			onStateChange?: (state: RealtimeState) => void;
			onLog?: (msg: string) => void;
		},
	) {}

	getState(): RealtimeState {
		return this.state;
	}

	private setState(next: RealtimeState): void {
		if (this.state === next) return;
		this.state = next;
		this.options.onStateChange?.(next);
	}

	private clearTimers(): void {
		if (this.heartbeatTimer !== null) {
			window.clearInterval(this.heartbeatTimer);
			this.heartbeatTimer = null;
		}
		if (this.reconnectTimer !== null) {
			window.clearTimeout(this.reconnectTimer);
			this.reconnectTimer = null;
		}
		if (this.coalesceTimer !== null) {
			window.clearTimeout(this.coalesceTimer);
			this.coalesceTimer = null;
		}
	}

	connect(): void {
		this.stopped = false;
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
			this.options.onLog?.(
				`Realtime WebSocket blocked: ${err instanceof Error ? err.message : String(err)}`,
			);
			this.disconnect();
			return;
		}

		const attemptSeq = ++this.connectSeq;
		this.clearTimers();
		this.setState("connecting");
		this.connectingPromise = true;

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
			this.connectingPromise = false;
			if (this.stopped || attemptSeq !== this.connectSeq) return;
			this.options.onLog?.(
				`Realtime WS ticket error: ${err instanceof Error ? err.message : String(err)}`,
			);
			this.setState("disconnected");
			this.scheduleReconnect();
			return;
		}

		this.connectingPromise = false;
		if (this.stopped || attemptSeq !== this.connectSeq) return;

		const latestCfg = this.options.getConfig() ?? cfg;
		let wsBase: string;
		try {
			wsBase = toWebSocketBaseUrl(latestCfg.serverUrl);
		} catch (err) {
			this.options.onLog?.(
				`Realtime WebSocket blocked: ${err instanceof Error ? err.message : String(err)}`,
			);
			this.setState("disconnected");
			return;
		}
		const safeDeviceId = sanitizeDeviceId(latestCfg.deviceId);
		const wsUrl = `${wsBase}/sync/ws?ticket=${encodeURIComponent(ticket)}&deviceId=${encodeURIComponent(safeDeviceId)}`;

		let socket: WebSocket;
		try {
			socket = new WebSocket(wsUrl);
		} catch (err) {
			this.options.onLog?.(
				`Realtime WebSocket init error: ${err instanceof Error ? err.message : String(err)}`,
			);
			this.setState("disconnected");
			this.scheduleReconnect();
			return;
		}

		this.ws = socket;

		socket.addEventListener("open", () => {
			if (this.ws !== socket || this.stopped) {
				socket.close();
				return;
			}
			this.backoffMs = INITIAL_RECONNECT_MS;
			this.setState("connected");
			this.heartbeatTimer = window.setInterval(() => {
				if (socket.readyState === WebSocket.OPEN) {
					try {
						socket.send("ping");
					} catch {
						// Ignore send error; close event will handle reconnect
					}
				}
			}, HEARTBEAT_INTERVAL_MS);
		});

		socket.addEventListener("message", (ev) => {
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

				this.pendingEvent = {
					seq: parsed.seq,
					path: parsed.path ?? "",
					action: parsed.action ?? "put",
					actor: parsed.actor ?? "remote",
				};
				if (this.coalesceTimer !== null) {
					window.clearTimeout(this.coalesceTimer);
				}
				this.coalesceTimer = window.setTimeout(() => {
					this.coalesceTimer = null;
					const latest = this.pendingEvent;
					this.pendingEvent = null;
					if (latest && !this.stopped) {
						this.options.onRemoteChange(latest);
					}
				}, EVENT_COALESCE_MS);
			} catch {
				// Ignore non-JSON control messages
			}
		});

		socket.addEventListener("close", () => {
			if (this.ws !== socket) return;
			this.ws = null;
			this.clearTimers();
			this.setState("disconnected");
			if (!this.stopped) {
				this.scheduleReconnect();
			}
		});

		socket.addEventListener("error", () => {
			if (this.ws !== socket) return;
			this.setState("disconnected");
		});
	}

	private scheduleReconnect(): void {
		if (this.stopped || this.reconnectTimer !== null) return;
		const delay = this.backoffMs;
		this.backoffMs = Math.min(MAX_RECONNECT_MS, this.backoffMs * 2);
		this.reconnectTimer = window.setTimeout(() => {
			this.reconnectTimer = null;
			if (!this.stopped) {
				this.connect();
			}
		}, delay);
	}

	reconnectNow(): void {
		if (this.stopped) return;
		this.backoffMs = INITIAL_RECONNECT_MS;
		if (this.ws && this.ws.readyState === WebSocket.OPEN) {
			try {
				this.ws.send("ping");
				return;
			} catch {
				// Fall through to reconnect
			}
		}
		if (this.reconnectTimer !== null) {
			window.clearTimeout(this.reconnectTimer);
			this.reconnectTimer = null;
		}
		if (this.state === "disconnected") {
			this.connect();
		}
	}

	disconnect(): void {
		this.stopped = true;
		this.connectSeq++;
		this.connectingPromise = false;
		this.pendingEvent = null;
		this.clearTimers();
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
