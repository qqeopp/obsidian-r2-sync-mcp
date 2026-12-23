import type { RequestUrlParam, RequestUrlResponse } from "obsidian";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	checkForPluginUpdate,
	compareSemver,
	DEFAULT_UPDATE_REPO,
	installPluginUpdate,
	isTrustedGitHubDownloadUrl,
	parseGitHubRepoFromUrl,
	type PluginUpdateAdapterLike,
	type RequestUrlLike,
} from "../src/updater";

function mockResponse(
	status: number,
	body: unknown,
	headers: Record<string, string> = {},
): RequestUrlResponse {
	const text = typeof body === "string" ? body : JSON.stringify(body);
	return {
		status,
		headers,
		text,
		json: typeof body === "string" ? null : body,
		arrayBuffer: new TextEncoder().encode(text).buffer,
	};
}

function createMemoryPluginAdapter(initial: Record<string, string> = {}) {
	const files = new Map<string, string>(Object.entries(initial));
	const dirs = new Set<string>();
	const adapter: PluginUpdateAdapterLike = {
		exists: async (p) => files.has(p) || dirs.has(p),
		read: async (p) => {
			const v = files.get(p);
			if (v === undefined) throw new Error(`Missing: ${p}`);
			return v;
		},
		write: async (p, data) => {
			files.set(p, data);
		},
		remove: async (p) => {
			files.delete(p);
		},
		mkdir: async (p) => {
			dirs.add(p);
		},
	};
	return { adapter, files, dirs };
}

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("GitHub Release plugin updater", () => {
	it("compares semver versions and validates GitHub repo / download URLs", () => {
		expect(compareSemver("0.1.0", "0.1.1")).toBe(-1);
		expect(compareSemver("v0.2.0", "0.2.0")).toBe(0);
		expect(compareSemver("0.2.0-beta.1", "0.2.0")).toBe(-1);
		expect(compareSemver("1.0.0", "0.9.9")).toBe(1);
		expect(compareSemver("invalid", "0.1.0")).toBeNull();

		expect(parseGitHubRepoFromUrl("https://github.com/alice/my-plugin.git")).toBe("alice/my-plugin");
		expect(parseGitHubRepoFromUrl("https://example.com/alice/my-plugin")).toBe(DEFAULT_UPDATE_REPO);
		expect(parseGitHubRepoFromUrl("")).toBe(DEFAULT_UPDATE_REPO);

		expect(
			isTrustedGitHubDownloadUrl(
				"https://github.com/qqeopp/obsidian-r2-sync-mcp/releases/download/0.1.1/main.js",
			),
		).toBe(true);
		expect(
			isTrustedGitHubDownloadUrl(
				"https://objects.githubusercontent.com/github-production-release-asset/main.js",
			),
		).toBe(true);
		expect(isTrustedGitHubDownloadUrl("http://github.com/a/b/main.js")).toBe(false);
		expect(isTrustedGitHubDownloadUrl("https://github.com.evil.example/main.js")).toBe(false);
	});

	it("checks latest GitHub release, sends API version header, and classifies 403/429 errors", async () => {
		const releasePayload = {
			tag_name: "0.2.0",
			name: "0.2.0 — Update",
			html_url: "https://github.com/qqeopp/obsidian-r2-sync-mcp/releases/tag/0.2.0",
			published_at: "2026-12-22T00:00:00Z",
			body: "Bug fixes and improvements",
			assets: [
				{
					name: "manifest.json",
					browser_download_url:
						"https://github.com/qqeopp/obsidian-r2-sync-mcp/releases/download/0.2.0/manifest.json",
				},
				{
					name: "main.js",
					browser_download_url:
						"https://github.com/qqeopp/obsidian-r2-sync-mcp/releases/download/0.2.0/main.js",
				},
				{
					name: "styles.css",
					browser_download_url:
						"https://github.com/qqeopp/obsidian-r2-sync-mcp/releases/download/0.2.0/styles.css",
				},
			],
		};
		let capturedHeaders: Record<string, string> | undefined;
		const fetcher: RequestUrlLike = async (params) => {
			capturedHeaders = params.headers;
			return mockResponse(200, releasePayload);
		};

		const updateRes = await checkForPluginUpdate("0.1.0", { fetcher });
		expect(updateRes.hasUpdate).toBe(true);
		expect(updateRes.latestVersion).toBe("0.2.0");
		expect(updateRes.assets.stylesCssUrl).toContain("styles.css");
		expect(capturedHeaders?.["X-GitHub-Api-Version"]).toBe("2022-11-28");

		const upToDate = await checkForPluginUpdate("0.2.0", { fetcher });
		expect(upToDate.hasUpdate).toBe(false);

		await expect(
			checkForPluginUpdate("0.1.0", { fetcher: async () => mockResponse(404, {}) }),
		).rejects.toThrow(/release/i);

		await expect(
			checkForPluginUpdate("0.1.0", { fetcher: async () => mockResponse(403, {}) }),
		).rejects.toThrow(/频率|rate limit/i);

		// 403 with explicit x-ratelimit-remaining: 0 and reset timestamp reports rate-limit reset time
		await expect(
			checkForPluginUpdate("0.1.0", {
				fetcher: async () =>
					mockResponse(403, {}, { "X-RateLimit-Remaining": "0", "X-RateLimit-Reset": "1800000000" }),
			}),
		).rejects.toThrow(/频率|rate limit/i);

		// 403 with remaining quota > 0 reports access denied rather than rate limit
		await expect(
			checkForPluginUpdate("0.1.0", {
				fetcher: async () => mockResponse(403, {}, { "X-RateLimit-Remaining": "57" }),
			}),
		).rejects.toThrow(/403|拒绝|access denied/i);

		// 429 always reports rate limit
		await expect(
			checkForPluginUpdate("0.1.0", { fetcher: async () => mockResponse(429, {}) }),
		).rejects.toThrow(/频率|rate limit/i);

		await expect(
			checkForPluginUpdate("0.1.0", {
				fetcher: async () => mockResponse(200, { ...releasePayload, assets: [] }),
			}),
		).rejects.toThrow(/manifest\.json|main\.js/);

		// HTTP 200 HTML response (e.g. captive portal) where Obsidian's res.json getter throws SyntaxError
		const html200Response = {
			status: 200,
			headers: {},
			text: "<!DOCTYPE html><html><body>Portal Login</body></html>",
			arrayBuffer: new ArrayBuffer(0),
			get json(): unknown {
				return JSON.parse(this.text) as unknown;
			},
		} as RequestUrlResponse;
		await expect(
			checkForPluginUpdate("0.1.0", {
				fetcher: async () => html200Response,
			}),
		).rejects.toThrow(/响应格式无效|Invalid GitHub release response payload/i);
	});

	it("times out hung GitHub API and asset download requests cleanly", async () => {
		vi.stubGlobal("window", {
			setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
			clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
		});

		const neverSettlingFetcher: RequestUrlLike = () => new Promise<RequestUrlResponse>(() => {});
		await expect(
			checkForPluginUpdate("0.1.0", { fetcher: neverSettlingFetcher, timeoutMs: 25 }),
		).rejects.toThrow(/超时|Timed out/i);

		const release = {
			repo: DEFAULT_UPDATE_REPO,
			currentVersion: "0.1.0",
			latestVersion: "0.2.0",
			tagName: "0.2.0",
			releaseName: "0.2.0",
			releaseUrl: "https://github.com/qqeopp/obsidian-r2-sync-mcp/releases/tag/0.2.0",
			publishedAt: null,
			notes: "",
			hasUpdate: true,
			assets: {
				manifestUrl:
					"https://github.com/qqeopp/obsidian-r2-sync-mcp/releases/download/0.2.0/manifest.json",
				mainJsUrl:
					"https://github.com/qqeopp/obsidian-r2-sync-mcp/releases/download/0.2.0/main.js",
				stylesCssUrl: null,
			},
		};
		const { adapter } = createMemoryPluginAdapter();
		await expect(
			installPluginUpdate(release, {
				pluginId: "cloudflare-r2-sync",
				pluginDir: ".obsidian/plugins/cloudflare-r2-sync",
				adapter,
				fetcher: neverSettlingFetcher,
				timeoutMs: 25,
			}),
		).rejects.toThrow(/超时|Timed out/i);
	});

	it("downloads, validates, installs assets without touching data.json, and rolls back even on partial writes or backup failures", async () => {
		const validManifest = JSON.stringify({
			id: "cloudflare-r2-sync",
			name: "Cloudflare R2 Sync",
			version: "0.2.0",
			minAppVersion: "1.5.0",
		});
		const validMainJs = `/* bundle */\n${"console.log('ok');\n".repeat(30)}`;
		const validStyles = ".cloud-sync-status { display: inline-flex; }\n";

		const release = {
			repo: DEFAULT_UPDATE_REPO,
			currentVersion: "0.1.0",
			latestVersion: "0.2.0",
			tagName: "0.2.0",
			releaseName: "0.2.0",
			releaseUrl: "https://github.com/qqeopp/obsidian-r2-sync-mcp/releases/tag/0.2.0",
			publishedAt: null,
			notes: "",
			hasUpdate: true,
			assets: {
				manifestUrl:
					"https://github.com/qqeopp/obsidian-r2-sync-mcp/releases/download/0.2.0/manifest.json",
				mainJsUrl:
					"https://github.com/qqeopp/obsidian-r2-sync-mcp/releases/download/0.2.0/main.js",
				stylesCssUrl:
					"https://github.com/qqeopp/obsidian-r2-sync-mcp/releases/download/0.2.0/styles.css",
			},
		};

		const pluginDir = ".obsidian/plugins/cloudflare-r2-sync";
		const oldManifest = '{"id":"cloudflare-r2-sync","version":"0.1.0"}';
		const { adapter, files } = createMemoryPluginAdapter({
			[`${pluginDir}/data.json`]: '{"settings":{"syncToken":"keep-me"}}',
			[`${pluginDir}/main.js`]: "/* old-main-js */",
			[`${pluginDir}/styles.css`]: "/* old-styles */",
			[`${pluginDir}/manifest.json`]: oldManifest,
		});

		const fetcher: RequestUrlLike = async (params: RequestUrlParam) => {
			if (params.url.endsWith("manifest.json")) return mockResponse(200, validManifest);
			if (params.url.endsWith("main.js")) return mockResponse(200, validMainJs);
			if (params.url.endsWith("styles.css")) return mockResponse(200, validStyles);
			return mockResponse(404, "not found");
		};

		// 1. Rejects mismatched plugin ID before writing any file
		await expect(
			installPluginUpdate(release, {
				pluginId: "different-plugin",
				pluginDir,
				appVersion: "1.7.2",
				adapter,
				fetcher,
			}),
		).rejects.toThrow(/ID/);
		expect(files.get(`${pluginDir}/main.js`)).toBe("/* old-main-js */");

		// 2. Rejects higher minAppVersion before writing any file
		await expect(
			installPluginUpdate(release, {
				pluginId: "cloudflare-r2-sync",
				pluginDir,
				appVersion: "1.4.0",
				adapter,
				fetcher,
			}),
		).rejects.toThrow(/1\.5\.0/);
		expect(files.get(`${pluginDir}/main.js`)).toBe("/* old-main-js */");

		// 3. Rejects mismatched manifest version before writing any file
		await expect(
			installPluginUpdate(release, {
				pluginId: "cloudflare-r2-sync",
				pluginDir,
				appVersion: "1.7.2",
				adapter,
				fetcher: async (params) => {
					if (params.url.endsWith("manifest.json")) {
						return mockResponse(
							200,
							JSON.stringify({
								id: "cloudflare-r2-sync",
								name: "Cloudflare R2 Sync",
								version: "0.1.9",
								minAppVersion: "1.5.0",
							}),
						);
					}
					return fetcher(params);
				},
			}),
		).rejects.toThrow(/不一致|mismatch/i);
		expect(files.get(`${pluginDir}/main.js`)).toBe("/* old-main-js */");
		expect(files.get(`${pluginDir}/styles.css`)).toBe("/* old-styles */");

		// 4. Rejects HTML error page or whitespace-only main.js
		await expect(
			installPluginUpdate(release, {
				pluginId: "cloudflare-r2-sync",
				pluginDir,
				appVersion: "1.7.2",
				adapter,
				fetcher: async (params) => {
					if (params.url.endsWith("manifest.json")) return mockResponse(200, validManifest);
					return mockResponse(200, "<!DOCTYPE html><html><body>Error</body></html>");
				},
			}),
		).rejects.toThrow(/HTML/);
		await expect(
			installPluginUpdate(release, {
				pluginId: "cloudflare-r2-sync",
				pluginDir,
				appVersion: "1.7.2",
				adapter,
				fetcher: async (params) => {
					if (params.url.endsWith("manifest.json")) return mockResponse(200, validManifest);
					if (params.url.endsWith("main.js")) return mockResponse(200, " ".repeat(400));
					return mockResponse(200, validStyles);
				},
			}),
		).rejects.toThrow(/过短|short/i);

		// 5. Aborts BEFORE writing any file if reading backup of existing main.js fails
		const origRead = adapter.read.bind(adapter);
		adapter.read = async (p) => {
			if (p.endsWith("main.js")) {
				throw new Error("EACCES locked");
			}
			return origRead(p);
		};
		await expect(
			installPluginUpdate(release, {
				pluginId: "cloudflare-r2-sync",
				pluginDir,
				appVersion: "1.7.2",
				adapter,
				fetcher,
			}),
		).rejects.toThrow(/备份|back up/i);
		expect(files.get(`${pluginDir}/styles.css`)).toBe("/* old-styles */");
		expect(files.get(`${pluginDir}/main.js`)).toBe("/* old-main-js */");
		expect(files.get(`${pluginDir}/manifest.json`)).toBe(oldManifest);
		adapter.read = origRead;

		// 6. Rolls back main.js AND styles.css when main.js write partially truncates then throws
		const origWrite = adapter.write.bind(adapter);
		let failMainOnce = true;
		adapter.write = async (p, data) => {
			if (p.endsWith("main.js") && failMainOnce) {
				failMainOnce = false;
				files.set(p, "/* CORRUPTED_PARTIAL */");
				throw new Error("Simulated partial main.js ENOSPC");
			}
			return origWrite(p, data);
		};
		await expect(
			installPluginUpdate(release, {
				pluginId: "cloudflare-r2-sync",
				pluginDir,
				appVersion: "1.7.2",
				adapter,
				fetcher,
			}),
		).rejects.toThrow("Simulated partial main.js ENOSPC");
		expect(files.get(`${pluginDir}/styles.css`)).toBe("/* old-styles */");
		expect(files.get(`${pluginDir}/main.js`)).toBe("/* old-main-js */");
		expect(files.get(`${pluginDir}/manifest.json`)).toBe(oldManifest);

		// 7. Rolls back manifest.json, main.js, AND styles.css if manifest.json truncates then throws
		let failManifestOnce = true;
		adapter.write = async (p, data) => {
			if (p.endsWith("manifest.json") && failManifestOnce) {
				failManifestOnce = false;
				files.set(p, "");
				throw new Error("Simulated partial manifest.json disk full");
			}
			return origWrite(p, data);
		};
		await expect(
			installPluginUpdate(release, {
				pluginId: "cloudflare-r2-sync",
				pluginDir,
				appVersion: "1.7.2",
				adapter,
				fetcher,
			}),
		).rejects.toThrow("Simulated partial manifest.json disk full");
		expect(files.get(`${pluginDir}/manifest.json`)).toBe(oldManifest);
		expect(files.get(`${pluginDir}/main.js`)).toBe("/* old-main-js */");
		expect(files.get(`${pluginDir}/styles.css`)).toBe("/* old-styles */");
		adapter.write = origWrite;

		// 8. Removes newly created styles.css on rollback when none existed previously
		const noStylesAdapter = createMemoryPluginAdapter({
			[`${pluginDir}/main.js`]: "/* old-main-js */",
			[`${pluginDir}/manifest.json`]: oldManifest,
		});
		const origNoStylesWrite = noStylesAdapter.adapter.write.bind(noStylesAdapter.adapter);
		let failNoStylesMainOnce = true;
		noStylesAdapter.adapter.write = async (p, data) => {
			if (p.endsWith("main.js") && failNoStylesMainOnce) {
				failNoStylesMainOnce = false;
				throw new Error("Simulated failure without prior styles");
			}
			return origNoStylesWrite(p, data);
		};
		await expect(
			installPluginUpdate(release, {
				pluginId: "cloudflare-r2-sync",
				pluginDir,
				appVersion: "1.7.2",
				adapter: noStylesAdapter.adapter,
				fetcher,
			}),
		).rejects.toThrow("Simulated failure without prior styles");
		expect(noStylesAdapter.files.has(`${pluginDir}/styles.css`)).toBe(false);
		expect(noStylesAdapter.files.get(`${pluginDir}/main.js`)).toBe("/* old-main-js */");

		// 9. Full install updates main.js, styles.css, manifest.json and preserves data.json
		const installed = await installPluginUpdate(release, {
			pluginId: "cloudflare-r2-sync",
			pluginDir,
			appVersion: "1.7.2",
			adapter,
			fetcher,
		});
		expect(installed).toEqual({
			installedVersion: "0.2.0",
			updatedStyles: true,
			pluginDir,
		});
		expect(files.get(`${pluginDir}/main.js`)).toBe(validMainJs);
		expect(files.get(`${pluginDir}/styles.css`)).toBe(validStyles);
		expect(files.get(`${pluginDir}/manifest.json`)).toBe(validManifest);
		expect(files.get(`${pluginDir}/data.json`)).toBe('{"settings":{"syncToken":"keep-me"}}');
	});
});
