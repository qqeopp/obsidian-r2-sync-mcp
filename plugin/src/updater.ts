import { requestUrl, type RequestUrlParam, type RequestUrlResponse } from "obsidian";
import { formatLocaleDateTime, tr } from "./i18n";

export const DEFAULT_UPDATE_REPO = "qqeopp/obsidian-r2-sync-mcp";

const GITHUB_API_BASE = "https://api.github.com";
const GITHUB_API_VERSION = "2022-11-28";
export const API_REQUEST_TIMEOUT_MS = 15_000;
export const ASSET_DOWNLOAD_TIMEOUT_MS = 30_000;
const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_MAIN_JS_BYTES = 10 * 1024 * 1024;
const MAX_STYLES_CSS_BYTES = 1 * 1024 * 1024;
const ALLOWED_DOWNLOAD_HOSTS = new Set([
	"github.com",
	"objects.githubusercontent.com",
	"release-assets.githubusercontent.com",
	"github-releases.githubusercontent.com",
]);

export type RequestUrlLike = (params: RequestUrlParam) => Promise<RequestUrlResponse>;

export interface PluginUpdateAdapterLike {
	exists(normalizedPath: string): Promise<boolean>;
	read(normalizedPath: string): Promise<string>;
	write(normalizedPath: string, data: string): Promise<void>;
	remove?(normalizedPath: string): Promise<void>;
	mkdir?(normalizedPath: string): Promise<void>;
}

export interface PluginUpdateReleaseInfo {
	repo: string;
	currentVersion: string;
	latestVersion: string;
	tagName: string;
	releaseName: string;
	releaseUrl: string;
	publishedAt: string | null;
	notes: string;
	hasUpdate: boolean;
	assets: {
		manifestUrl: string;
		mainJsUrl: string;
		stylesCssUrl: string | null;
	};
}

export interface InstallPluginUpdateResult {
	installedVersion: string;
	updatedStyles: boolean;
	pluginDir: string;
}

interface ParsedSemver {
	major: number;
	minor: number;
	patch: number;
	prerelease: string[];
}

export function parseSemver(raw: string | undefined | null): ParsedSemver | null {
	if (!raw) return null;
	const cleaned = raw.trim().replace(/^v/i, "");
	const match = cleaned.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
	if (!match) return null;
	return {
		major: Number(match[1]),
		minor: Number(match[2]),
		patch: Number(match[3]),
		prerelease: match[4] ? match[4].split(".") : [],
	};
}

/**
 * Compare two semantic version strings. Returns -1 if a < b, 0 if equal, 1 if a > b, or null if either is invalid.
 */
export function compareSemver(a: string, b: string): -1 | 0 | 1 | null {
	const pa = parseSemver(a);
	const pb = parseSemver(b);
	if (!pa || !pb) return null;

	for (const key of ["major", "minor", "patch"] as const) {
		if (pa[key] !== pb[key]) {
			return pa[key] < pb[key] ? -1 : 1;
		}
	}

	const aPre = pa.prerelease;
	const bPre = pb.prerelease;
	if (aPre.length === 0 && bPre.length === 0) return 0;
	if (aPre.length === 0) return 1;
	if (bPre.length === 0) return -1;

	const maxLen = Math.max(aPre.length, bPre.length);
	for (let i = 0; i < maxLen; i++) {
		const sa = aPre[i];
		const sb = bPre[i];
		if (sa === undefined) return -1;
		if (sb === undefined) return 1;
		if (sa === sb) continue;
		const na = /^\d+$/.test(sa) ? Number(sa) : null;
		const nb = /^\d+$/.test(sb) ? Number(sb) : null;
		if (na !== null && nb !== null) {
			return na < nb ? -1 : 1;
		}
		if (na !== null) return -1;
		if (nb !== null) return 1;
		return sa < sb ? -1 : 1;
	}
	return 0;
}

export function parseGitHubRepoFromUrl(url?: string | null): string {
	if (!url) return DEFAULT_UPDATE_REPO;
	try {
		const parsed = new URL(url.trim());
		if (parsed.protocol !== "https:" || parsed.hostname.toLowerCase() !== "github.com") {
			return DEFAULT_UPDATE_REPO;
		}
		const parts = parsed.pathname
			.replace(/\.git$/i, "")
			.split("/")
			.filter(Boolean);
		if (parts.length >= 2) {
			const candidate = `${parts[0]}/${parts[1]}`;
			if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(candidate)) {
				return candidate;
			}
		}
	} catch {
		// Fall through to default repository
	}
	return DEFAULT_UPDATE_REPO;
}

export function isTrustedGitHubDownloadUrl(rawUrl: string): boolean {
	try {
		const parsed = new URL(rawUrl);
		if (parsed.protocol !== "https:") return false;
		const host = parsed.hostname.toLowerCase();
		if (ALLOWED_DOWNLOAD_HOSTS.has(host)) return true;
		return host.endsWith(".githubusercontent.com");
	} catch {
		return false;
	}
}

interface GitHubReleaseAsset {
	name?: unknown;
	browser_download_url?: unknown;
}

interface GitHubReleasePayload {
	tag_name?: unknown;
	name?: unknown;
	html_url?: unknown;
	published_at?: unknown;
	body?: unknown;
	assets?: unknown;
}

function getHeaderCaseInsensitive(
	headers: Record<string, string> | undefined,
	name: string,
): string | null {
	if (!headers) return null;
	const target = name.toLowerCase();
	for (const [k, v] of Object.entries(headers)) {
		if (k.toLowerCase() === target && typeof v === "string") {
			return v.trim();
		}
	}
	return null;
}

async function fetchWithTimeout(
	fetcher: RequestUrlLike,
	params: RequestUrlParam,
	timeoutMs: number,
	label: string,
): Promise<RequestUrlResponse> {
	if (
		!(timeoutMs > 0) ||
		typeof window === "undefined" ||
		typeof window.setTimeout !== "function"
	) {
		return fetcher(params);
	}
	let timerId: number | null = null;
	const requestPromise = fetcher(params);
	const timeoutPromise = new Promise<never>((_resolve, reject) => {
		timerId = window.setTimeout(() => {
			timerId = null;
			const secs = Math.max(1, Math.round(timeoutMs / 1000));
			reject(
				new Error(
					tr(
						`请求 ${label} 超时（超过 ${secs} 秒），请检查网络连接。`,
						`Timed out requesting ${label} after ${secs}s; check your network connection.`,
					),
				),
			);
		}, timeoutMs);
	});
	// Prevent unhandled rejection if request settles after timeout wins.
	requestPromise.catch(() => {});
	try {
		return await Promise.race([requestPromise, timeoutPromise]);
	} finally {
		if (timerId !== null) {
			window.clearTimeout(timerId);
		}
	}
}

function findAssetUrl(assets: GitHubReleaseAsset[], targetName: string): string | null {
	for (const asset of assets) {
		if (asset.name === targetName && typeof asset.browser_download_url === "string") {
			const url = asset.browser_download_url.trim();
			if (isTrustedGitHubDownloadUrl(url)) {
				return url;
			}
		}
	}
	return null;
}

export async function checkForPluginUpdate(
	currentVersion: string,
	options?: {
		repo?: string;
		fetcher?: RequestUrlLike;
		timeoutMs?: number;
	},
): Promise<PluginUpdateReleaseInfo> {
	const repo = options?.repo?.trim() || DEFAULT_UPDATE_REPO;
	const fetcher = options?.fetcher ?? requestUrl;
	const timeoutMs = options?.timeoutMs ?? API_REQUEST_TIMEOUT_MS;
	const apiUrl = `${GITHUB_API_BASE}/repos/${repo}/releases/latest`;

	const res = await fetchWithTimeout(
		fetcher,
		{
			url: apiUrl,
			method: "GET",
			headers: {
				Accept: "application/vnd.github+json",
				"X-GitHub-Api-Version": GITHUB_API_VERSION,
			},
			throw: false,
		},
		timeoutMs,
		"GitHub API",
	);

	if (res.status === 404) {
		throw new Error(
			tr(
				`GitHub 仓库 ${repo} 尚未发布任何 Release。`,
				`No GitHub release found for ${repo}.`,
			),
		);
	}
	if (res.status === 403 || res.status === 429) {
		const remaining = getHeaderCaseInsensitive(res.headers, "x-ratelimit-remaining");
		const resetRaw = getHeaderCaseInsensitive(res.headers, "x-ratelimit-reset");
		const isRateLimit = res.status === 429 || remaining === null || remaining === "0";
		if (isRateLimit) {
			const resetSec = resetRaw && /^\d+$/.test(resetRaw) ? Number(resetRaw) : NaN;
			if (Number.isFinite(resetSec) && resetSec > 0) {
				const resetAt = formatLocaleDateTime(resetSec * 1000);
				throw new Error(
					tr(
						`GitHub API 访问频率受限，请在 ${resetAt} 后重试。`,
						`GitHub API rate limit reached; try again after ${resetAt}.`,
					),
				);
			}
			throw new Error(
				tr(
					"GitHub API 访问频率受限，请稍后再试。",
					"GitHub API rate limit reached; please try again later.",
				),
			);
		}
		throw new Error(
			tr(
				"GitHub API 访问被拒绝（HTTP 403），请检查网络或代理设置。",
				"GitHub API access denied (HTTP 403); check network or proxy restrictions.",
			),
		);
	}
	if (res.status !== 200) {
		throw new Error(
			tr(
				`检查更新失败（HTTP ${res.status}）。`,
				`Failed to check for updates (HTTP ${res.status}).`,
			),
		);
	}

	let payload: GitHubReleasePayload | null;
	try {
		payload = res.json as GitHubReleasePayload | null;
	} catch {
		throw new Error(
			tr("GitHub Release 响应格式无效。", "Invalid GitHub release response payload."),
		);
	}
	if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
		throw new Error(
			tr("GitHub Release 响应格式无效。", "Invalid GitHub release response payload."),
		);
	}

	const tagName = typeof payload.tag_name === "string" ? payload.tag_name.trim() : "";
	const latestVersion = tagName.replace(/^v/i, "");
	if (!parseSemver(latestVersion)) {
		throw new Error(
			tr(
				`最新 Release 版本号无效：${tagName || "(空)"}。`,
				`Latest release has an invalid semantic version: ${tagName || "(empty)"}.`,
			),
		);
	}

	const rawAssets = Array.isArray(payload.assets)
		? (payload.assets.filter((a) => a && typeof a === "object") as GitHubReleaseAsset[])
		: [];
	const manifestUrl = findAssetUrl(rawAssets, "manifest.json");
	const mainJsUrl = findAssetUrl(rawAssets, "main.js");
	const stylesCssUrl = findAssetUrl(rawAssets, "styles.css");

	if (!manifestUrl || !mainJsUrl) {
		throw new Error(
			tr(
				`Release ${tagName} 缺少必要的插件资产（manifest.json 或 main.js）。`,
				`Release ${tagName} is missing required plugin assets (manifest.json or main.js).`,
			),
		);
	}

	const cmp = compareSemver(currentVersion, latestVersion);
	const hasUpdate = cmp !== null ? cmp < 0 : currentVersion.trim() !== latestVersion;
	const releaseUrl =
		typeof payload.html_url === "string" && payload.html_url.startsWith("https://github.com/")
			? payload.html_url
			: `https://github.com/${repo}/releases/tag/${encodeURIComponent(tagName)}`;

	return {
		repo,
		currentVersion: currentVersion.trim().replace(/^v/i, ""),
		latestVersion,
		tagName,
		releaseName: typeof payload.name === "string" && payload.name.trim() ? payload.name.trim() : tagName,
		releaseUrl,
		publishedAt: typeof payload.published_at === "string" ? payload.published_at : null,
		notes: typeof payload.body === "string" ? payload.body.trim() : "",
		hasUpdate,
		assets: {
			manifestUrl,
			mainJsUrl,
			stylesCssUrl,
		},
	};
}

async function downloadTextAsset(
	url: string,
	name: string,
	maxBytes: number,
	fetcher: RequestUrlLike,
	timeoutMs: number,
): Promise<string> {
	if (!isTrustedGitHubDownloadUrl(url)) {
		throw new Error(
			tr(`拒绝从不受信任的地址下载 ${name}。`, `Refused to download ${name} from an untrusted URL.`),
		);
	}
	const res = await fetchWithTimeout(
		fetcher,
		{
			url,
			method: "GET",
			throw: false,
		},
		timeoutMs,
		name,
	);
	if (res.status !== 200) {
		throw new Error(
			tr(
				`下载 ${name} 失败（HTTP ${res.status}）。`,
				`Failed to download ${name} (HTTP ${res.status}).`,
			),
		);
	}
	const text = typeof res.text === "string" ? res.text : "";
	const byteLength = new TextEncoder().encode(text).byteLength;
	if (byteLength === 0 || byteLength > maxBytes) {
		throw new Error(
			tr(
				`下载的 ${name} 大小异常（${byteLength} B）。`,
				`Downloaded ${name} has an unexpected size (${byteLength} bytes).`,
			),
		);
	}
	if (/^\s*<(?:!doctype\s+html|html\b)/i.test(text)) {
		throw new Error(
			tr(
				`下载的 ${name} 内容异常（返回了 HTML 页面）。`,
				`Downloaded ${name} looks like an HTML error page instead of a plugin asset.`,
			),
		);
	}
	return text;
}

async function readExistingBackup(
	adapter: PluginUpdateAdapterLike,
	path: string,
	label: string,
): Promise<{ existed: boolean; content: string | null }> {
	const existed = await adapter.exists(path);
	if (!existed) {
		return { existed: false, content: null };
	}
	let readError: unknown = null;
	const content = await adapter.read(path).catch((err: unknown) => {
		readError = err;
		return null;
	});
	if (readError !== null || content === null) {
		const msg =
			readError instanceof Error
				? readError.message
				: typeof readError === "string"
					? readError
					: "unknown error";
		throw Object.assign(
			new Error(
				tr(
					`更新前备份现有 ${label} 失败，已中止更新：${msg}`,
					`Failed to back up existing ${label} before update; update aborted: ${msg}`,
				),
			),
			{ cause: readError },
		);
	}
	return { existed: true, content };
}

export async function installPluginUpdate(
	release: PluginUpdateReleaseInfo,
	context: {
		pluginId: string;
		pluginDir: string;
		appVersion?: string;
		adapter: PluginUpdateAdapterLike;
		fetcher?: RequestUrlLike;
		timeoutMs?: number;
	},
): Promise<InstallPluginUpdateResult> {
	const fetcher = context.fetcher ?? requestUrl;
	const timeoutMs = context.timeoutMs ?? ASSET_DOWNLOAD_TIMEOUT_MS;
	const pluginDir = context.pluginDir.replace(/\\/g, "/").replace(/\/+$/, "");
	if (!pluginDir) {
		throw new Error(
			tr("无法定位本地插件安装目录。", "Unable to resolve local plugin directory."),
		);
	}

	// Step 1: Download & validate all assets in memory before modifying local files
	const manifestText = await downloadTextAsset(
		release.assets.manifestUrl,
		"manifest.json",
		MAX_MANIFEST_BYTES,
		fetcher,
		timeoutMs,
	);
	let parsedManifest: Record<string, unknown>;
	try {
		const parsed = JSON.parse(manifestText) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			throw new Error("not an object");
		}
		parsedManifest = parsed as Record<string, unknown>;
	} catch {
		throw new Error(
			tr("下载的 manifest.json 不是合法的 JSON。", "Downloaded manifest.json is not valid JSON."),
		);
	}

	if (parsedManifest.id !== context.pluginId) {
		const actualId = typeof parsedManifest.id === "string" ? parsedManifest.id : "(invalid)";
		throw new Error(
			tr(
				`下载的 manifest.json 插件 ID 不匹配（期望 ${context.pluginId}，实际 ${actualId}）。`,
				`Downloaded manifest.json plugin ID mismatch (expected ${context.pluginId}, got ${actualId}).`,
			),
		);
	}
	const installedVersion =
		typeof parsedManifest.version === "string" ? parsedManifest.version.trim() : "";
	if (!parseSemver(installedVersion)) {
		throw new Error(
			tr("下载的 manifest.json 缺少合法版本号。", "Downloaded manifest.json has an invalid version."),
		);
	}
	if (compareSemver(installedVersion, release.latestVersion) !== 0) {
		throw new Error(
			tr(
				`下载的 manifest.json 版本与目标 Release 不一致（期望 v${release.latestVersion}，实际 v${installedVersion}）。`,
				`Downloaded manifest.json version mismatch (expected v${release.latestVersion}, got v${installedVersion}).`,
			),
		);
	}
	const minAppVersion =
		typeof parsedManifest.minAppVersion === "string" ? parsedManifest.minAppVersion.trim() : "";
	if (minAppVersion && context.appVersion) {
		const appCmp = compareSemver(context.appVersion, minAppVersion);
		if (appCmp !== null && appCmp < 0) {
			throw new Error(
				tr(
					`新版本 v${installedVersion} 需要 Obsidian v${minAppVersion} 及以上（当前为 v${context.appVersion}）。`,
					`Version v${installedVersion} requires Obsidian v${minAppVersion}+ (current: v${context.appVersion}).`,
				),
			);
		}
	}

	const mainJsText = await downloadTextAsset(
		release.assets.mainJsUrl,
		"main.js",
		MAX_MAIN_JS_BYTES,
		fetcher,
		timeoutMs,
	);
	if (mainJsText.trim().length < 256) {
		throw new Error(
			tr("下载的 main.js 内容过短，已中止更新。", "Downloaded main.js is unexpectedly short; update aborted."),
		);
	}

	let stylesCssText: string | null = null;
	if (release.assets.stylesCssUrl) {
		stylesCssText = await downloadTextAsset(
			release.assets.stylesCssUrl,
			"styles.css",
			MAX_STYLES_CSS_BYTES,
			fetcher,
			timeoutMs,
		);
	}

	// Step 2: Back up all target files before writing (never touching data.json); abort if any backup fails
	const manifestPath = `${pluginDir}/manifest.json`;
	const mainJsPath = `${pluginDir}/main.js`;
	const stylesPath = `${pluginDir}/styles.css`;

	if (!(await context.adapter.exists(pluginDir)) && context.adapter.mkdir) {
		await context.adapter.mkdir(pluginDir);
	}

	const manifestBackup = await readExistingBackup(context.adapter, manifestPath, "manifest.json");
	const mainJsBackup = await readExistingBackup(context.adapter, mainJsPath, "main.js");
	const stylesBackup =
		stylesCssText !== null
			? await readExistingBackup(context.adapter, stylesPath, "styles.css")
			: { existed: false, content: null };

	// Mark each file as attempted BEFORE calling write() so partial-write failures always roll back.
	let attemptedStyles = false;
	let attemptedMainJs = false;
	let attemptedManifest = false;
	try {
		if (stylesCssText !== null) {
			attemptedStyles = true;
			await context.adapter.write(stylesPath, stylesCssText);
		}
		attemptedMainJs = true;
		await context.adapter.write(mainJsPath, mainJsText);
		attemptedManifest = true;
		await context.adapter.write(manifestPath, manifestText);
	} catch (err) {
		if (attemptedManifest) {
			if (manifestBackup.content !== null) {
				await context.adapter.write(manifestPath, manifestBackup.content).catch(() => {});
			} else if (!manifestBackup.existed && context.adapter.remove) {
				await context.adapter.remove(manifestPath).catch(() => {});
			}
		}
		if (attemptedMainJs) {
			if (mainJsBackup.content !== null) {
				await context.adapter.write(mainJsPath, mainJsBackup.content).catch(() => {});
			} else if (!mainJsBackup.existed && context.adapter.remove) {
				await context.adapter.remove(mainJsPath).catch(() => {});
			}
		}
		if (attemptedStyles) {
			if (stylesBackup.content !== null) {
				await context.adapter.write(stylesPath, stylesBackup.content).catch(() => {});
			} else if (!stylesBackup.existed && context.adapter.remove) {
				await context.adapter.remove(stylesPath).catch(() => {});
			}
		}
		throw err;
	}

	return {
		installedVersion,
		updatedStyles: stylesCssText !== null,
		pluginDir,
	};
}
