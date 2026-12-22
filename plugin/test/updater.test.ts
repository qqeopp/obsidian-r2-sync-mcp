import type { RequestUrlParam, RequestUrlResponse } from "obsidian";
import { describe, expect, it } from "vitest";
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

function mockResponse(status: number, body: unknown): RequestUrlResponse {
	const text = typeof body === "string" ? body : JSON.stringify(body);
	return {
		status,
		headers: {},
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
			isTrustedGitHubDownloadUrl("https://github.com/qqeopp/obsidian-r2-sync-mcp/releases/download/0.1.1/main.js"),
		).toBe(true);
		expect(
			isTrustedGitHubDownloadUrl("https://objects.githubusercontent.com/github-production-release-asset/main.js"),
		).toBe(true);
		expect(isTrustedGitHubDownloadUrl("http://github.com/a/b/main.js")).toBe(false);
		expect(isTrustedGitHubDownloadUrl("https://github.com.evil.example/main.js")).toBe(false);
	});

	it("checks latest GitHub Release and detects updates or errors cleanly", async () => {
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
		const fetcher: RequestUrlLike = async () => mockResponse(200, releasePayload);

		const updateRes = await checkForPluginUpdate("0.1.0", { fetcher });
		expect(updateRes.hasUpdate).toBe(true);
		expect(updateRes.latestVersion).toBe("0.2.0");
		expect(updateRes.assets.stylesCssUrl).toContain("styles.css");

		const upToDate = await checkForPluginUpdate("0.2.0", { fetcher });
		expect(upToDate.hasUpdate).toBe(false);

		await expect(
			checkForPluginUpdate("0.1.0", { fetcher: async () => mockResponse(404, {}) }),
		).rejects.toThrow(/Release/);

		await expect(
			checkForPluginUpdate("0.1.0", { fetcher: async () => mockResponse(403, {}) }),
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
		).rejects.toThrow(/响应格式无效|Invalid GitHub Release response payload/);
	});

	it("downloads, validates, installs assets without touching data.json, and rolls back on write error", async () => {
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
				manifestUrl: "https://github.com/qqeopp/obsidian-r2-sync-mcp/releases/download/0.2.0/manifest.json",
				mainJsUrl: "https://github.com/qqeopp/obsidian-r2-sync-mcp/releases/download/0.2.0/main.js",
				stylesCssUrl: "https://github.com/qqeopp/obsidian-r2-sync-mcp/releases/download/0.2.0/styles.css",
			},
		};

		const pluginDir = ".obsidian/plugins/cloudflare-r2-sync";
		const { adapter, files } = createMemoryPluginAdapter({
			[`${pluginDir}/data.json`]: '{"settings":{"syncToken":"keep-me"}}',
			[`${pluginDir}/main.js`]: "/* old-main-js */",
			[`${pluginDir}/styles.css`]: "/* old-styles */",
			[`${pluginDir}/manifest.json`]: '{"id":"cloudflare-r2-sync","version":"0.1.0"}',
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

		// 4. Rejects HTML error page returned for main.js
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
		expect(files.get(`${pluginDir}/main.js`)).toBe("/* old-main-js */");

		// 5. Rolls back styles.css if main.js write throws
		const origWrite = adapter.write.bind(adapter);
		adapter.write = async (p, data) => {
			if (p.endsWith("main.js")) {
				throw new Error("Simulated main.js failure");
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
		).rejects.toThrow("Simulated main.js failure");
		expect(files.get(`${pluginDir}/styles.css`)).toBe("/* old-styles */");
		expect(files.get(`${pluginDir}/main.js`)).toBe("/* old-main-js */");

		// 6. Rolls back both main.js and styles.css if manifest.json write throws
		adapter.write = async (p, data) => {
			if (p.endsWith("manifest.json")) {
				throw new Error("Simulated disk full");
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
		).rejects.toThrow("Simulated disk full");
		expect(files.get(`${pluginDir}/main.js`)).toBe("/* old-main-js */");
		expect(files.get(`${pluginDir}/styles.css`)).toBe("/* old-styles */");
		adapter.write = origWrite;

		// 7. Removes newly created styles.css on rollback when none existed previously
		const noStylesAdapter = createMemoryPluginAdapter({
			[`${pluginDir}/main.js`]: "/* old-main-js */",
			[`${pluginDir}/manifest.json`]: '{"id":"cloudflare-r2-sync","version":"0.1.0"}',
		});
		const origNoStylesWrite = noStylesAdapter.adapter.write.bind(noStylesAdapter.adapter);
		noStylesAdapter.adapter.write = async (p, data) => {
			if (p.endsWith("main.js")) {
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

		// 8. Full install updates main.js, styles.css, manifest.json and preserves data.json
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
