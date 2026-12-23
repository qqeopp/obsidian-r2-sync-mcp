import { tr } from "./i18n";
import type { SyncProgressEvent, SyncStats } from "./sync-types";

export function basenameOf(path?: string): string {
	if (!path) return "";
	const normalized = path.replace(/\\/g, "/").replace(/\/+$/, "");
	const idx = normalized.lastIndexOf("/");
	return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

export function truncateLabel(text: string, maxLen = 28): string {
	if (maxLen <= 0) return "";
	const chars = Array.from(text);
	if (chars.length <= maxLen) return text;
	if (maxLen === 1) return "…";
	return `${chars.slice(0, maxLen - 1).join("")}…`;
}

export function truncateErrorText(text: string, maxLen = 200): string {
	const normalized = text.replace(/\s+/g, " ").trim();
	if (!normalized) return "(empty response)";
	if (normalized.length <= maxLen) return normalized;
	return `${normalized.slice(0, maxLen - 1)}…`;
}

export function formatClock(timestamp: number): string {
	const d = new Date(timestamp);
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatTimeHMS(timestamp: number): string {
	const d = new Date(timestamp);
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function formatLogTimestamp(timestamp: number, now = Date.now()): string {
	const d = new Date(timestamp);
	const ref = new Date(now);
	const pad = (n: number) => String(n).padStart(2, "0");
	const hms = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
	const sameDay =
		d.getFullYear() === ref.getFullYear() &&
		d.getMonth() === ref.getMonth() &&
		d.getDate() === ref.getDate();
	if (sameDay) return hms;
	return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hms}`;
}

export function formatDurationMs(ms: number): string {
	if (!Number.isFinite(ms) || ms < 0) return "0ms";
	if (ms < 1000) return `${Math.round(ms)}ms`;
	return `${(ms / 1000).toFixed(1)}s`;
}

export function formatSyncSummaryParts(stats: SyncStats): string {
	const parts: string[] = [];
	if (stats.pulled > 0) parts.push(tr(`拉取 ${stats.pulled}`, `Pulled ${stats.pulled}`));
	if (stats.pushed > 0) parts.push(tr(`上传 ${stats.pushed}`, `Pushed ${stats.pushed}`));
	if (stats.moved > 0) parts.push(tr(`移动 ${stats.moved}`, `Moved ${stats.moved}`));
	if (stats.merged > 0) parts.push(tr(`合并 ${stats.merged}`, `Merged ${stats.merged}`));
	const delCount = stats.deletedLocal + stats.deletedRemote;
	if (delCount > 0) parts.push(tr(`删除 ${delCount}`, `Deleted ${delCount}`));
	if (stats.conflicts > 0) parts.push(tr(`冲突副本 ${stats.conflicts}`, `Conflicts ${stats.conflicts}`));
	if (stats.skippedTooLarge > 0) {
		parts.push(tr(`跳过大文件 ${stats.skippedTooLarge}`, `Skipped large ${stats.skippedTooLarge}`));
	}
	if (stats.errors.length > 0) parts.push(tr(`失败 ${stats.errors.length}`, `Failed ${stats.errors.length}`));
	return parts.length > 0 ? parts.join(" · ") : tr("无文件变动", "No changes");
}

export function formatBytes(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
	if (bytes < 1024) return `${Math.round(bytes)} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
	return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatQuotaBytes(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
	if (bytes < 1000) return `${Math.round(bytes)} B`;
	if (bytes < 1000 * 1000) return `${(bytes / 1000).toFixed(1)} KB`;
	if (bytes < 1000 * 1000 * 1000) return `${(bytes / (1000 * 1000)).toFixed(1)} MB`;
	return `${(bytes / (1000 * 1000 * 1000)).toFixed(2)} GB`;
}

export interface LargeTransferView {
	direction: "upload" | "download";
	path: string;
	sizeBytes: number;
	chunkCurrent?: number;
	chunkTotal?: number;
	extraCount: number;
}

export interface LargeTransferParts {
	arrow: string;
	name: string;
	meta: string;
}

export function formatLargeTransferParts(view: LargeTransferView): LargeTransferParts {
	const arrow = view.direction === "upload" ? "↑" : "↓";
	const name = basenameOf(view.path);
	const sizeText = formatBytes(view.sizeBytes);
	const chunkText =
		view.chunkTotal && view.chunkTotal > 0 ? ` (${view.chunkCurrent ?? 0}/${view.chunkTotal})` : "";
	const moreText = view.extraCount > 0 ? ` +${view.extraCount}` : "";
	return {
		arrow,
		name,
		meta: `· ${sizeText}${chunkText}${moreText}`,
	};
}

export function formatLargeTransferLabel(view: LargeTransferView): string {
	const parts = formatLargeTransferParts(view);
	return `${parts.arrow} ${truncateLabel(parts.name, 22)} ${parts.meta}`;
}

export function formatPhaseLabel(phase?: SyncProgressEvent["phase"]): string {
	switch (phase) {
		case "connecting":
			return tr("连接云端", "Connecting");
		case "pulling":
			return tr("拉取远端变更", "Pulling remote changes");
		case "deleting":
			return tr("同步远端删除", "Syncing remote deletions");
		case "pushing":
			return tr("检查并上传文件", "Checking & uploading");
		case "done":
			return tr("完成", "Done");
		case "error":
			return tr("失败", "Failed");
		default:
			return tr("空闲", "Idle");
	}
}

/**
 * Parse a bounded integer from a numeric text input. Returns null on blank
 * input so deleting characters mid-edit does not silently write 0.
 */
export function parseBoundedInt(
	raw: string,
	fallback: number,
	min: number,
	max: number,
): number | null {
	const trimmed = raw.trim();
	if (trimmed === "") return null;
	const parsed = Number(trimmed);
	if (!Number.isFinite(parsed)) return fallback;
	return Math.max(min, Math.min(max, Math.round(parsed)));
}

/**
 * Parse a bounded decimal number from a numeric text input. Returns null on blank
 * input so editing does not unexpectedly overwrite existing settings.
 */
export function parseBoundedNumber(
	raw: string,
	fallback: number,
	min: number,
	max: number,
	decimals = 2,
): number | null {
	const trimmed = raw.trim();
	if (trimmed === "") return null;
	const parsed = Number(trimmed);
	if (!Number.isFinite(parsed)) return fallback;
	const clamped = Math.max(min, Math.min(max, parsed));
	const factor = Math.pow(10, decimals);
	return Math.round(clamped * factor) / factor;
}

export function hasControlCharacters(value: string): boolean {
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
			return true;
		}
	}
	return false;
}

export function stripControlCharacters(value: string): string {
	let out = "";
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code > 0x1f && (code < 0x7f || code > 0x9f)) {
			out += value[i];
		}
	}
	return out;
}

export function sanitizeDeviceId(raw: string | undefined | null, fallback = "obsidian-device"): string {
	if (!raw) return fallback;
	const cleaned = stripControlCharacters(raw).trim().slice(0, 64);
	return cleaned || fallback;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export function isLoopbackHostname(hostname: string): boolean {
	return LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

export type ServerUrlValidationResult =
	| { ok: true; url: string }
	| { ok: false; error: string };

export function validateServerUrl(raw: string): ServerUrlValidationResult {
	const trimmed = raw.trim().replace(/\/+$/, "");
	if (!trimmed) {
		return {
			ok: false,
			error: tr("请输入服务器地址（https://...）。", "Enter your server URL (https://...)."),
		};
	}
	if (hasControlCharacters(trimmed)) {
		return {
			ok: false,
			error: tr(
				"服务器地址包含无效控制字符，请重新输入 HTTPS 地址。",
				"Server URL contains invalid control characters; enter a valid HTTPS URL.",
			),
		};
	}

	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		return {
			ok: false,
			error: tr(
				"服务器地址格式无效，请输入完整的 HTTPS 地址（如 https://your-sync-worker.example.com）。",
				"Invalid server URL format. Enter a full HTTPS URL (e.g. https://your-sync-worker.example.com).",
			),
		};
	}

	if (parsed.username || parsed.password) {
		return {
			ok: false,
			error: tr(
				"服务器地址不应包含用户名或密码，请仅填写 HTTPS 基础地址。",
				"Server URL must not include credentials; provide the base HTTPS URL only.",
			),
		};
	}

	if (parsed.search || parsed.hash) {
		return {
			ok: false,
			error: tr(
				"服务器地址不应包含查询参数或锚点（? / #），请仅填写基础地址。",
				"Server URL must not include query parameters or fragments; provide the base URL only.",
			),
		};
	}

	if (parsed.protocol === "https:") {
		return { ok: true, url: trimmed };
	}

	if (parsed.protocol === "http:") {
		if (isLoopbackHostname(parsed.hostname)) {
			return { ok: true, url: trimmed };
		}
		return {
			ok: false,
			error: tr(
				"远程服务器地址必须使用 HTTPS（https://...）；仅 localhost、127.0.0.1 和 [::1] 允许 HTTP。",
				"Remote server URL must use HTTPS (https://...); HTTP is only allowed for localhost, 127.0.0.1, and [::1].",
			),
		};
	}

	if (parsed.protocol === "ws:" || parsed.protocol === "wss:") {
		if (parsed.protocol === "ws:" && !isLoopbackHostname(parsed.hostname)) {
			return {
				ok: false,
				error: tr(
					"远程实时连接必须使用 HTTPS / WSS；请填写 https://... 地址（仅本地 loopback 允许 HTTP / WS）。",
					"Remote realtime connections require HTTPS / WSS; enter an https://... URL (HTTP/WS only allowed on loopback).",
				),
			};
		}
		return {
			ok: false,
			error: tr(
				"服务器地址请填写 HTTP/HTTPS 地址（如 https://...），实时 WebSocket 会自动切换为 WSS。",
				"Enter an HTTP/HTTPS base URL (https://...); WebSocket will automatically use WSS.",
			),
		};
	}

	return {
		ok: false,
		error: tr("不支持的服务器协议，请使用 HTTPS（https://...）。", "Unsupported URL scheme; use HTTPS (https://...)."),
	};
}

export function normalizeServerUrl(raw: string): string {
	const res = validateServerUrl(raw);
	if (!res.ok) {
		throw new Error(res.error);
	}
	return res.url;
}

export function toWebSocketBaseUrl(raw: string): string {
	const base = normalizeServerUrl(raw);
	const parsed = new URL(base);
	if (parsed.protocol === "https:") {
		return base.replace(/^https:/i, "wss:");
	}
	if (parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname)) {
		return base.replace(/^http:/i, "ws:");
	}
	throw new Error(
		tr("远程 WebSocket 连接必须使用 WSS (HTTPS)。", "Remote WebSocket connection must use WSS (HTTPS)."),
	);
}

const KNOWN_PLACEHOLDER_TOKENS = new Set([
	"dev-sync-token-change-me",
	"dev-admin-password-change-me",
	"your-sync-token",
	"sync-token",
	"changeme",
	"change-me",
	"replace-me",
	"example",
	"password",
	"secret",
	"test",
	"123456",
]);

export function evaluateSyncTokenStrength(token: string): {
	level: "neutral" | "warn" | "medium" | "good";
	message: string;
} {
	const trimmed = token.trim();
	if (!trimmed) {
		return {
			level: "neutral",
			message: tr(
				"提示：建议使用至少 32 位高熵随机生成的 SYNC_TOKEN。",
				"Tip: use a randomly generated SYNC_TOKEN of at least 32 characters.",
			),
		};
	}
	const lower = trimmed.toLowerCase();
	const uniqueChars = new Set(trimmed).size;
	if (
		KNOWN_PLACEHOLDER_TOKENS.has(lower) ||
		lower.includes("change-me") ||
		trimmed.length < 24 ||
		uniqueChars < 4
	) {
		return {
			level: "warn",
			message: tr(
				`警告：当前 Sync token 较弱或为示例占位符（${trimmed.length} 位），建议替换为 >= 32 位高熵随机密钥。`,
				`Warning: current sync token is weak or a placeholder (${trimmed.length} chars); replace with >= 32 random chars.`,
			),
		};
	}
	if (trimmed.length < 32) {
		return {
			level: "medium",
			message: tr(
				`提示：Sync token 长度为 ${trimmed.length} 位，推荐使用 >= 32 位随机生成的密钥。`,
				`Tip: sync token length is ${trimmed.length} chars; >= 32 random chars recommended.`,
			),
		};
	}
	return {
		level: "good",
		message: tr(
			`密钥强度良好（${trimmed.length} 位）。`,
			`Strong token (${trimmed.length} chars).`,
		),
	};
}
